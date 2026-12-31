/**
 * The one way a credential reaches a git process (WP-07, decision D2).
 *
 * A user's git token lives in the user secret wallet (WP-05), encrypted. It is
 * resolved server-side by `ReactoryUserSecretService.resolveForUse(userId, key)`
 * — a mutation takes a *wallet key* (`credentialRef`), never a token — and it
 * leaves this module in exactly one direction: into the environment of one git
 * child, where `GIT_ASKPASS` points at a shim that answers git's prompt from
 * that environment.
 *
 * What is deliberately *not* done anywhere here:
 *
 * - the token is never in argv (a process list is world readable),
 * - the token is never written into a file: the shim reads it from the
 *   environment, so the shim holds no secret and the temp folder it lives in
 *   can be deleted the moment the command returns,
 * - the token is never written to the workspace, `.git/config`, or
 *   `~/.git-credentials`,
 * - the token is never returned to a client and never logged: anything git
 *   prints passes through `scrubToken` before it reaches a message, an audit
 *   record or a response.
 *
 * `~/.git-credentials` and a `credential.helper store` are out of scope by
 * decision: see the wallet design note §6.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { WorkspaceError } from '../workspaceFile';

/** The wallet service, as this module needs it (WP-05). */
export interface IGitSecretReader {
  resolveForUse(userId: string, key: string): Promise<string>;
}

export const USER_SECRET_SERVICE_ID = 'core.ReactoryUserSecretService@1.0.0';

/** The environment variable the shim reads the token from. */
export const GIT_TOKEN_ENV = 'REACTOR_GIT_TOKEN';

/**
 * The username git offers alongside a token. GitHub, GitLab and Bitbucket all
 * accept any non-empty username with a PAT; `x-access-token` is the one GitHub
 * documents for its installation tokens.
 */
export const GIT_ASKPASS_USERNAME = 'x-access-token';

/**
 * The shim itself. It carries no secret: it prints the value the git process
 * was given in its own environment. Written to a server-owned temp folder,
 * executed and deleted within one operation.
 */
export const GIT_ASKPASS_SCRIPT = [
  '#!/bin/sh',
  '# Reactory git askpass shim (WP-07).',
  '#',
  '# Git runs this file to answer its prompt for a username or a password. The',
  '# token is in the environment of the git process that runs this, never in this',
  '# file and never in an argument list, and the folder this file lives in is',
  '# removed as soon as the git command has finished.',
  'case "$1" in',
  '  Username*|username*) printf \'%s\\n\' "${REACTOR_GIT_USERNAME:-x-access-token}" ;;',
  '  *) printf \'%s\\n\' "${REACTOR_GIT_TOKEN}" ;;',
  'esac',
  '',
].join('\n');

export interface IGitAskPass {
  /** The shim's absolute path — what `GIT_ASKPASS` is set to. */
  shim: string;
  /** The server-owned temp folder that holds the shim, and nothing else. */
  directory: string;
  /** The environment for one git child: the shim's path and the token. */
  env: Record<string, string>;
  /** Delete the shim and its folder. Safe to call twice. */
  dispose(): void;
}

/**
 * Write a shim that answers git's prompt with `token` and return the
 * environment that points git at it.
 *
 * The folder is created by the server with `mkdtemp` (mode 0700) in the system
 * temp directory and holds one file, mode 0700: the owner may read and execute
 * it, nobody else may do either. (0700 rather than 0400 because git has to
 * *execute* the file — a file git cannot execute is reported as
 * \"cannot exec ...: Permission denied\" and no credential is offered. No group or
 * other bit is set, so the file is as private as a 0600 file would be.)
 *
 * The token is only in `env`, and therefore only in the environment of the git
 * process this call was made for.
 */
export function createGitAskPass(token: string): IGitAskPass {
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('a git askpass shim needs a token');
  }

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'reactor-git-askpass-'));
  const shim = path.join(directory, 'askpass.sh');
  fs.writeFileSync(shim, GIT_ASKPASS_SCRIPT, { encoding: 'utf8', mode: 0o700 });
  fs.chmodSync(shim, 0o700);
  fs.chmodSync(directory, 0o700);

  let disposed = false;
  return {
    shim,
    directory,
    env: { GIT_ASKPASS: shim, [GIT_TOKEN_ENV]: token },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      try {
        fs.unlinkSync(shim);
      } catch {
        // already gone
      }
      try {
        fs.rmdirSync(directory);
      } catch {
        // already gone
      }
    },
  };
}

/**
 * Run `run` with an askpass environment for `token`, and delete the shim
 * afterwards whatever happened. With no token the child gets no askpass shim at
 * all (`GIT_ASKPASS` stays empty and `GIT_TERMINAL_PROMPT=0` is set by the
 * runner), so a remote that needs a credential fails at once with
 * `AUTH_FAILED` instead of prompting forever.
 */
export async function withGitAskPass<T>(
  token: string | null | undefined,
  run: (env: Record<string, string>) => Promise<T>,
): Promise<T> {
  if (!token) return run({});
  const askpass = createGitAskPass(token);
  try {
    return await run(askpass.env);
  } finally {
    askpass.dispose();
  }
}

/**
 * Remove a token from text that is about to leave this module — git's own
 * stderr, an error detail, a log line.
 *
 * The plain value is replaced, and so is its URL-encoded form: a remote URL git
 * echoes back may have been percent-encoded. A token of one or two characters
 * is not scrubbed (replacing every \"a\" would be worse than the risk — and a
 * token that short is not a token).
 */
export function scrubToken(text: string, token?: string | null): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  if (typeof token !== 'string' || token.length < 4) return text;

  let out = text.split(token).join('***');
  const encoded = encodeURIComponent(token);
  if (encoded !== token) out = out.split(encoded).join('***');
  // An `Authorization: Basic base64(user:token)` header, if git ever echoed one.
  const encodedPair = Buffer.from(`${GIT_ASKPASS_USERNAME}:${token}`, 'utf8').toString('base64');
  if (encodedPair.length >= 8) out = out.split(encodedPair).join('***');
  return out;
}

/** The last line git would print is already capped by maxBuffer; a message is not a log dump. */
export function truncateGitOutput(text: string, limit = 2000): string {
  if (typeof text !== 'string') return '';
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit)}\n[output truncated]`;
}

/** The wallet's own refusal, when it has a code. */
interface IWalletError {
  code?: string;
  message?: string;
}

/**
 * Resolve `credentialRef` to the token to hand to a git child.
 *
 * `null` when the caller named no credential — the operation then runs without
 * one and git's own `AUTH_FAILED` (for a remote that needs auth) is the answer.
 *
 * Every way the wallet can refuse becomes `AUTH_FAILED` with the reason in the
 * message, because that is what the client acts on: the remote cannot be
 * authenticated and the user has to set or fix a wallet entry.
 */
export async function resolveGitToken(
  userId: string,
  credentialRef: string | null | undefined,
  reader: IGitSecretReader | null,
): Promise<string | null> {
  const ref = typeof credentialRef === 'string' ? credentialRef.trim() : '';
  if (ref.length === 0) return null;

  if (!reader || typeof reader.resolveForUse !== 'function') {
    throw new WorkspaceError(
      'AUTH_FAILED',
      'The credential wallet is not available on this server',
      `${USER_SECRET_SERVICE_ID} is not registered, so the credential "${ref}" cannot be read.`,
    );
  }

  try {
    const token = await reader.resolveForUse(String(userId), ref);
    if (typeof token !== 'string' || token.length === 0) {
      throw new WorkspaceError(
        'AUTH_FAILED',
        `The wallet entry "${ref}" has no value`,
        'Rotate the secret in your wallet, then try again.',
      );
    }
    return token;
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
    const walletError = error as IWalletError;
    const code = typeof walletError?.code === 'string' ? walletError.code : 'AUTH_FAILED';
    const reason = typeof walletError?.message === 'string' ? walletError.message : `The wallet entry "${ref}" could not be read.`;
    throw new WorkspaceError('AUTH_FAILED', `The credential "${ref}" cannot be used: ${walletReason(code)}`, reason);
  }
}

const walletReason = (code: string): string => {
  switch (code) {
    case 'NOT_FOUND':
      return 'there is no such entry in your wallet';
    case 'REVOKED':
      return 'it was revoked';
    case 'INVALID_KEY':
      return 'that is not a valid wallet key';
    case 'FORBIDDEN':
      return 'it belongs to another user';
    case 'ENCRYPTION_NOT_CONFIGURED':
      return 'the server cannot decrypt secrets (REACTORY_CREDENTIAL_KEY is not set)';
    default:
      return 'the wallet refused to read it';
  }
};
