//@ts-ignore
import { Strategy as GoogleStrategy } from 'passport-google-oauth20';
import Helpers, { OnDoneCallback } from '../helpers';
import { Application, NextFunction, Response } from 'express';
import passport from 'passport';
import logger from '@reactory/server-core/logging';
import AuthTelemetry from '../telemetry';
import { beginTenantOAuth, completeTenantOAuth, isCallbackFailure } from '../tenantOAuth';
import { loginFailureUrl, providerFailureReason } from '../loginFailure';

const { 
  GOOGLE_CLIENT_ID = 'GOOGLE_CLIENT_ID',
  GOOGLE_CLIENT_SECRET = 'GOOGLE_CLIENT_SECRET',
  GOOLGE_CALLBACK_URL = 'http://localhost:4000/auth/google/callback',
  GOOGLE_OAUTH_SCOPE = 'openid email profile https://www.googleapis.com/auth/userinfo.profile',
  
} = process.env

/**
 * Google verify callback. The callback route resolves the tenant from the
 * validated CSRF state before passport calls this, so `context.partner` is set.
 */
export const googleVerifyCallback = async (
  req: Reactory.Server.ReactoryExpressRequest,
  accessToken: string,
  refreshToken: any,
  profile: any,
  done: OnDoneCallback
) => {
  const startTime = Date.now();
  let clientKey = 'api';
  
  try {
    // This callback function is called when the user has successfully authenticated with Google.
    // The `profile` object contains information about the authenticated user.
        
    // const googleProfile = await getGoogleProfile(authority);
    logger.info('Google Profile', { profile })
    const { context } = req;
    
    // Record OAuth callback received
    AuthTelemetry.recordOAuthCallback('google', clientKey);
    
    const userService  = context.getService<Reactory.Service.IReactoryUserService>('core.UserService@1.0.0');

    const email = profile.emails && profile.emails[0].value;
    const googleId = profile.id;
    const { name, displayName } = profile;
  
    if (!context.user) {
      // log in the system user.
      context.user = await userService.findUserWithEmail(process.env.REACTORY_APPLICATION_EMAIL);
    }
    
    if (!context.partner) {
      const duration = (Date.now() - startTime) / 1000;
      logger.error('Missing partner in context for Google callback');
      AuthTelemetry.recordFailure('google', clientKey, 'client_not_found', duration);
      return done(new Error('Client not found'), false);
    }

    clientKey = context.partner.key;

    // Track attempt with actual client key
    AuthTelemetry.recordAttempt('google', clientKey);
  
    const authProps = {
      googleId,
      displayName,
      accessToken,
    }

    let user = await userService.findUserWithEmail(email);
    if(!user) {
      user = await userService.createUser({
        email,
        firstName: name.givenName,
        lastName: name.familyName,
      });
    }
    user.avatar = profile.photos && profile.photos[0].value;
    user.avatarProvider = 'google';
    const googleAuth = user.authentications.find(auth => auth.provider === 'google');
    if(!googleAuth) {
      user.authentications.push({ 
        provider: 'google',
        lastLogin: new Date(),
        props: authProps
      });
    } else {
      googleAuth.lastLogin = new Date();
      googleAuth.props = authProps;
    }

    // Update user last login
    user.lastLogin = new Date();
    
    // Persist the provider sign-in without a full-document save, which can drop a
    // session another client application added concurrently. `recordProviderLogin`
    // updates lastLogin and the matching membership's lastLogin atomically.
    await Helpers.recordProviderLogin(user, {
      clientId: context.partner?._id?.toString(),
    });
    
    Helpers.generateLoginToken(user, req.ip, clientKey, req.context).then((loginToken) => {
      const duration = (Date.now() - startTime) / 1000;
      AuthTelemetry.recordSuccess('google', clientKey, duration, user._id.toString());
      return done(null, loginToken);
    }).catch((error) => {
      const duration = (Date.now() - startTime) / 1000;
      AuthTelemetry.recordFailure('google', clientKey, 'token_generation_failed', duration);
      logger.error('Failed to generate login token for Google auth', error);
      return done(error, false);
    });

  } catch (error) {
    const duration = (Date.now() - startTime) / 1000;
    AuthTelemetry.recordFailure('google', clientKey, 'authentication_error', duration);
    logger.error('Google authentication error', error);
    return done(error as Error, false);
  }
};

const GoogleOAuthStrategy: passport.Strategy = new GoogleStrategy({
  clientID: GOOGLE_CLIENT_ID,
  clientSecret: GOOGLE_CLIENT_SECRET,
  callbackURL: GOOLGE_CALLBACK_URL,
  passReqToCallback: true,
  scope: GOOGLE_OAUTH_SCOPE.split(' '),
}, googleVerifyCallback);

export const useGoogleRoutes = (app: Application) => {
  /**
   * Google Start Endpoint. The CSRF state is minted by StateManager, stored in
   * the session and round-tripped through Google; the callback compares the
   * two before resolving the tenant from it.
   */
  app.get(
    '/auth/google/start',
    async (req: Reactory.Server.ReactoryExpressRequest, res: Response, next: NextFunction) => {
      try {
        const begun = await beginTenantOAuth(req, res, 'google');
        if (!begun) return;
        const { clientKey, strategyName, state } = begun;

        logger.debug('Starting Google OAuth flow', { clientKey, strategyName });

        passport.authenticate(strategyName, {
          scope: GOOGLE_OAUTH_SCOPE.split(' '),
          state,
        })(req, res, next);
      } catch (ex) {
        logger.error('An error occurred while trying to authenticate with Google', ex);
        res.status(500).send({ error: 'An error occurred while trying to authenticate with Google' });
      }
    }
  );

  app.get('/auth/google/failure', (req: Reactory.Server.ReactoryExpressRequest, res: Response) => {
    res.status(401).send({ error: 'Authentication with Google failed' });
  });

  app.get(
    '/auth/google/callback',
    async (req: Reactory.Server.ReactoryExpressRequest, res: Response, next: NextFunction) => {
      try {
        const resolved = await completeTenantOAuth(req, 'google');
        if (isCallbackFailure(resolved)) {
          AuthTelemetry.recordCSRFValidation('google', false);
          return res.status(resolved.status).send({ error: 'Authentication with Google failed', reason: resolved.error });
        }
        AuthTelemetry.recordCSRFValidation('google', true);

        const { partner, strategyName } = resolved;
        const failureRedirectUrl = loginFailureUrl(partner.siteUrl, 'google', providerFailureReason(req));

        const onCompletion = (err: any, user: { token: string } | false) => {
          if (err) {
            logger.error('An error occurred while authenticating with Google', err);
            res.status(500).send({ error: 'An error occurred while trying to authenticate with Google' });
          } else if (!user) {
            res.status(302).redirect(failureRedirectUrl);
          } else {
            res.status(302).redirect(`${partner.siteUrl}?auth_token=${user.token}`);
          }
        };

        passport.authenticate(strategyName, {
          failureRedirect: failureRedirectUrl,
          scope: GOOGLE_OAUTH_SCOPE.split(' '),
        }, onCompletion)(req, res, next);
      } catch (ex) {
        logger.error('Google OAuth callback error', ex);
        res.status(500).send({ error: 'An error occurred while trying to authenticate with Google' });
      }
    });
};

export default GoogleOAuthStrategy;
