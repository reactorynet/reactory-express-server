import Reactory from "@reactorynet/reactory-core";
import yaml from 'js-yaml';
import fs from 'fs';
import logger from '@reactory/server-core/logging';
import { interpolateEnv } from '@reactory/server-core/data/clientConfigs/helpers/configLoader';

const {
  REACTORY_APPLICATION_EMAIL = "reactory@reactory.local",
  REACTORY_APPLICATION_PASSWORD = "reactory-password",
  REACTORY_APPLICATION_ANONUSER_EMAIL = "anon@reactory.local",
  REACTORY_APPLICATION_ANONUSER_USERNAME = "reactoryanon",
  REACTORY_APPLICATION_ANONUSER_PASSWORD = "anonymouspassword",
} = process.env;

/**
 * Reads the seed accounts in users.yaml, replacing ${NAME} and ${NAME:fallback}
 * with environment variables the same way the YAML client configs are loaded.
 * Returns an empty list if the file is missing or cannot be read.
 */
export const loadSeedUsers = (
  file: string,
  env: NodeJS.ProcessEnv = process.env,
): Reactory.Server.IStaticallyLoadedUser[] => {
  if (!fs.existsSync(file)) return [];
  logger.info(`Loading users from YAML file: ${file}`);
  try {
    const warnings: string[] = [];
    const users = interpolateEnv(yaml.load(fs.readFileSync(file, 'utf8')), env, warnings);
    if (warnings.length > 0) logger.warn(`Seed users in ${file}: ${warnings.join('; ')}`);
    return Array.isArray(users) ? (users as Reactory.Server.IStaticallyLoadedUser[]) : [];
  } catch (error) {
    logger.error(`Error loading users from YAML file: ${error.message}`);
    return [];
  }
};

const USERS_YAML = `${process.env.APPLICATION_ROOT || 'app'}/data/clientConfigs/reactory/authentication/users.yaml`;
const USERS_TO_LOAD = loadSeedUsers(USERS_YAML);

/**
 * The Application account is the account that will be used by the client application to connect to the 
 * server. Whenever this value changes, all client applications need to hve their password updated.
 */
const APPLICATION_ACCOUNT: Reactory.Server.IStaticallyLoadedUser = {
  email: REACTORY_APPLICATION_EMAIL,
  roles: ['ADMIN', 'DEVELOPER'],
  firstName: 'Reactory',
  lastName: 'Admin',
  teams: [],
  password: REACTORY_APPLICATION_PASSWORD,
  username: "reactory",
};

/**
 * Each application requires an anonymous user account. The anonymous user account is required
 * for the client application to login. 
 */
const APPLICATION_ANON_USER_ACCOUNT: Reactory.Server.IStaticallyLoadedUser = {
  email: REACTORY_APPLICATION_ANONUSER_EMAIL,
  roles: ['ANON'],
  firstName: 'Reactory Anonymous',
  lastName: 'User',
  username: REACTORY_APPLICATION_ANONUSER_USERNAME,
  teams: [],
  password: REACTORY_APPLICATION_ANONUSER_PASSWORD,
};

const users: Reactory.Server.IStaticallyLoadedUser[] = [
  APPLICATION_ACCOUNT,
  APPLICATION_ANON_USER_ACCOUNT,
  ...USERS_TO_LOAD
];

export default users;