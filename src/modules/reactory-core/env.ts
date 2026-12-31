/**
 * The environment variables this module uses.
 *
 * Code outside `src/modules` declares its variables here too, because the core
 * module ships with every build of the server. The list is shown on the
 * `/environment` page. Set `secret: true` for a value that must never be shown.
 */
const env = [
  // Server and runtime
  {
    key: 'NODE_ENV',
    description: 'Node environment the process runs in, for example development or production.',
    defaultValue: 'development',
  },
  {
    key: 'MODE',
    description: 'Deployment mode of the server, for example development, QA or production.',
    defaultValue: 'development',
  },
  {
    key: 'API_PORT',
    description: 'Port the API server listens on.',
    defaultValue: '4000',
  },
  {
    key: 'API_URI_ROOT',
    description: 'Public root URL of this API server.',
    defaultValue: 'http://localhost:4000',
  },
  {
    key: 'API_ROOT',
    description: 'Read by the CORS configuration. It has no effect at present.',
  },
  {
    key: 'CDN_ROOT',
    description: 'Public root URL that clients load CDN content from.',
    defaultValue: 'http://localhost:4000/cdn',
  },
  {
    key: 'DOMAIN_NAME',
    description: 'Domain name the server runs under. Used for the session cookie.',
  },
  {
    key: 'DEFAULT_DOMAIN',
    description: 'Domain used in the placeholder address for users who have no email address.',
  },
  {
    key: 'SERVER_ID',
    description: 'Identifier of this server. Used in the session cookie name and in logs and status output.',
  },
  {
    key: 'SERVER_IP',
    description: 'IP address the API server listens on. All addresses when not set.',
  },
  {
    key: 'APPLICATION_ID',
    description: 'Graph id reported to Apollo Server.',
    defaultValue: 'reactory',
  },
  {
    key: 'APPLICATION_ROOT',
    description: 'Folder the application code runs from: src for source, app for a compiled build.',
    defaultValue: 'src',
  },
  {
    key: 'VERSION',
    description: 'Version recorded when the core application record is first created.',
    defaultValue: '1.0.0',
  },
  {
    key: 'npm_package_version',
    description: 'Version from package.json, shown on the health endpoint. Set by the package manager.',
  },
  {
    key: 'LOG_LEVEL',
    description: 'Lowest level of log message that is written.',
    defaultValue: 'debug',
  },
  {
    key: 'EMIT_STACK_FRAME_GENERATION',
    description: 'Set to false to leave the calling stack frame out of log entries.',
    defaultValue: 'true',
  },
  {
    key: 'TRUST_PROXY',
    description: 'Which proxies to trust for the client address: false, true, a number of hops, or a list of addresses.',
    defaultValue: '1',
  },
  {
    key: 'MAX_FILE_UPLOAD',
    description: 'Largest request body or file upload the server accepts.',
    defaultValue: '20mb',
  },
  {
    key: 'HOSTNAME',
    description: 'Host name of the machine or container. Set by the operating system.',
  },
  {
    key: 'HOME',
    description: 'Home folder of the user that runs the process. Set by the operating system.',
  },
  {
    key: 'NVM_DIR',
    description: 'Folder where nvm is installed. Used when client plugins are compiled.',
  },
  {
    key: 'REACTORY_RUNTIME',
    description: 'Runtime that owns the process. Set to electron by the desktop application.',
  },
  {
    key: 'REACTORY_IS_BUILDING',
    description: 'Set to true by the build so that only console logging is used.',
    defaultValue: 'false',
  },
  {
    key: 'REACTORY_ADMIN',
    description: 'Name of the server administrator shown in the API status.',
    defaultValue: 'none',
  },
  {
    key: 'REACTORY_ADMIN_CONTANCT',
    description: 'Contact details of the server administrator shown in the API status. The name is spelled this way in the code.',
    defaultValue: 'none',
  },
  {
    key: 'CORS_DEBUG',
    description: 'Set to true to log CORS decisions.',
    defaultValue: 'false',
  },
  {
    key: 'MORGAN_MIDDLEWARE_ENABLED',
    description: 'Set to true to log HTTP requests.',
    defaultValue: 'false',
  },
  {
    key: 'MORGAN_MIDDLEWARE_FILTERS',
    description: 'Comma-separated filters applied to the HTTP request log.',
  },
  {
    key: 'HEALTH_CHECK_TIMEOUT_MS',
    description: 'Time in milliseconds allowed for a health check.',
    defaultValue: '1500',
  },
  {
    key: 'HEALTH_READY_TIMEOUT_MS',
    description: 'Time in milliseconds allowed for a readiness check.',
    defaultValue: '1000',
  },
  {
    key: 'HEALTH_READY_DEPENDENCIES',
    description: 'Comma-separated services the readiness check waits for. An empty value turns the dependency check off.',
  },
  {
    key: 'GRPC_ENABLED',
    description: 'Set to true to start the gRPC server.',
  },
  {
    key: 'GRPC_PORT',
    description: 'Port the gRPC server listens on.',
    defaultValue: '50051',
  },
  {
    key: 'REACTORY_DATA_CENTER_ID',
    description: 'Data centre number used when ids are generated.',
    defaultValue: '1',
  },
  {
    key: 'REACTORY_WORKER_ID',
    description: 'Worker number used when ids are generated.',
    defaultValue: '1',
  },
  {
    key: 'REACTORY_WORKER_EPOCH',
    description: 'Start time, in milliseconds, used when ids are generated.',
    defaultValue: '1609459200000',
  },
  {
    key: 'REACTORY_POD_ID',
    description: 'Identifier of this server process, used as the owner of distributed locks. Built from the host name and process id when not set.',
  },

  // Folders
  {
    key: 'APP_DATA_ROOT',
    description: 'Root folder for application data and CDN content that the server reads and writes. REACTORY_DATA is used when this is not set.',
  },
  {
    key: 'API_DATA_ROOT',
    description: 'Read by the Excel writer. It has no effect at present.',
  },
  {
    key: 'APP_SYSTEM_FONTS',
    description: 'Folder that holds the fonts used when PDF documents are rendered.',
  },
  {
    key: 'WEBROOT',
    description: 'Web root folder used when resources are installed.',
  },
  {
    key: 'REACTORY_DATA',
    description: 'Root folder for data that is not part of the application itself, such as the workflow catalogue, plugins and profiles. Falls back to APP_DATA_ROOT.',
  },
  {
    key: 'REACTORY_HOME',
    description: 'Root folder that holds the Reactory projects.',
  },
  {
    key: 'REACTORY_SERVER',
    description: 'Root folder of the Reactory server project. Uses the process working directory when not set.',
  },
  {
    key: 'REACTORY_CLIENT',
    description: 'Root folder of the Reactory PWA client project.',
  },
  {
    key: 'REACTORY_CLIENT_ENV_TARGET',
    description: 'Suffix of the client environment files that are written at startup.',
    defaultValue: 'local',
  },
  {
    key: 'REACTORY_ELECTRON',
    description: 'Root folder of the desktop application project. Used by the desktop build workflow.',
  },
  {
    key: 'REACTORY_WORKFLOW_ES',
    description: 'Root folder of the workflow-es project. Used by the workflow engine test workflow.',
  },

  // Modules and applications
  {
    key: 'MODULES_ENABLED',
    description: 'Name, without .json, of the file that lists the modules to load.',
  },
  {
    key: 'CLIENTS_ENABLED',
    description: 'Name, with or without .json, of the file that lists the client applications to load.',
    defaultValue: 'enabled-clients.reactory.json',
  },
  {
    key: 'REACTORY_CLIENT_CONFIGURATION_LOCK_TTL_MS',
    description: 'Time in milliseconds that one server may hold the lock while it loads client configurations.',
    defaultValue: '300000',
  },
  {
    key: 'REACTORY_NAVIGATOR_URL',
    description: 'URL of the system navigator. When set, the /cosmos route is added.',
  },
  {
    key: 'REACTORY_PLUGIN_SRI',
    description: 'Whether plugin scripts get subresource integrity hashes: auto, on or off.',
    defaultValue: 'auto',
  },

  // Default application
  {
    key: 'REACTORY_APPLICATION_USERNAME',
    description: 'User name of the default application\'s system user.',
    defaultValue: 'reactory',
  },
  {
    key: 'REACTORY_APPLICATION_EMAIL',
    description: 'Email address of the default application\'s system user.',
    defaultValue: 'reactory@reactory.local',
  },
  {
    key: 'REACTORY_APPLICATION_PASSWORD',
    description: 'Password of the default application\'s system user.',
    secret: true,
  },
  {
    key: 'REACTORY_APPLICATION_USER_AUTO_CREATE',
    description: 'Set to false to stop the system user being created at startup.',
    defaultValue: 'true',
  },
  {
    key: 'REACTORY_APPLICATION_PORT',
    description: 'Port written to the default application\'s client environment file.',
    defaultValue: '3000',
  },
  {
    key: 'REACTORY_APPLICATION_ANONUSER_USERNAME',
    description: 'User name of the anonymous user.',
    defaultValue: 'reactoryanon',
  },
  {
    key: 'REACTORY_APPLICATION_ANONUSER_EMAIL',
    description: 'Email address of the anonymous user.',
    defaultValue: 'anon@reactory.local',
  },
  {
    key: 'REACTORY_APPLICATION_ANONUSER_PASSWORD',
    description: 'Password of the anonymous user.',
    secret: true,
  },
  {
    key: 'REACTORY_ANONUSER_EMAIL',
    description: 'Anonymous user email address written to the default application\'s client environment file.',
  },
  {
    key: 'REACTORY_ANONUSER_PASSWORD',
    description: 'Anonymous user password written to the default application\'s client environment file.',
    secret: true,
  },
  {
    key: 'REACTORY_CLIENT_PUBLIC_KEY',
    description: 'Public key of the default application.',
    defaultValue: 'reactory-local-public-key',
    secret: false,
  },
  {
    key: 'REACTORY_SITE_URL',
    description: 'Public URL of the default application.',
    defaultValue: 'http://localhost:3000',
  },
  {
    key: 'REACTORY_NATIVEAPP_URI',
    description: 'URI of the native application. Added to the allowed origins.',
  },
  {
    key: 'REACTORY_APP_WHITELIST',
    description: 'Comma-separated extra origins that may call the API.',
  },
  {
    key: 'REACTORY_EMAIL_SEND_VIA',
    description: 'Service the default application sends email through.',
    defaultValue: 'sendgrid',
  },
  {
    key: 'SENDGRID_API_KEY',
    description: 'SendGrid API key used to send email.',
    secret: true,
  },
  {
    key: 'MAIL_REDIRECT_ADDRESS',
    description: 'Shown in the startup log. It does not redirect mail at present.',
  },
  {
    key: 'SYSTEM_USER_ID',
    description: 'Id of the user that system actions run as.',
    defaultValue: 'not-set',
  },
  {
    key: 'SYSTEM_USER_EMAIL',
    description: 'Email address of the user that system actions run as.',
  },
  {
    key: 'SYSADMIN_EMAIL',
    description: 'Email address of the system administrator that is created at startup.',
    defaultValue: 'system@local.host',
  },
  {
    key: 'KB_SYSTEM_USER',
    description: 'Email address of the user that knowledge base workflows run as.',
    defaultValue: 'kb@reactory.net',
  },
  {
    key: 'KB_SYSTEM_USER_PASSWORD',
    description: 'Password of the user that knowledge base workflows run as.',
    secret: true,
  },

  // Authentication and sessions
  {
    key: 'SECRET_SAUCE',
    description: 'Secret used to sign tokens and sessions. Also the fallback encryption key for stored tokens. Changing it signs users out.',
    secret: true,
  },
  {
    key: 'SESSION_SECRET',
    description: 'Secret used to sign sessions. Falls back to SECRET_SAUCE.',
    secret: true,
  },
  {
    key: 'OAUTH_TOKEN_ENCRYPTION_KEY',
    description: 'Key used to encrypt stored OAuth tokens. Falls back to GOOGLE_TOKEN_ENCRYPTION_KEY, then SECRET_SAUCE.',
    secret: true,
  },
  {
    key: 'GOOGLE_TOKEN_ENCRYPTION_KEY',
    description: 'Key used to encrypt stored Google access tokens.',
    secret: true,
  },
  {
    key: 'AUTH_REALM',
    description: 'Realm name shown by basic authentication.',
    defaultValue: 'Reactory',
  },
  {
    key: 'JWT_ISSUER',
    description: 'Issuer claim written to access tokens.',
    defaultValue: 'id.reactory.net',
  },
  {
    key: 'JWT_SUB',
    description: 'Subject claim written to access tokens.',
    defaultValue: 'reactory-auth',
  },
  {
    key: 'JWT_AUD',
    description: 'Audience claim written to access tokens.',
    defaultValue: 'app.reactory.net',
  },
  {
    key: 'JWT_EXP_AMOUNT',
    description: 'How long an access token lasts, in JWT_EXP_UNIT.',
    defaultValue: '24',
  },
  {
    key: 'JWT_EXP_UNIT',
    description: 'Unit of time for JWT_EXP_AMOUNT, for example h for hours.',
    defaultValue: 'h',
  },
  {
    key: 'JWT_MAX_SESSION_DAYS',
    description: 'Longest time in days that a session can be renewed after sign-in.',
    defaultValue: '30',
  },
  {
    key: 'REACTORY_SESSION_STORE',
    description: 'Where sign-in sessions are stored: file-store for files or mongo for MongoDB.',
  },
  {
    key: 'REACTORY_SESSION_STORE_PATH',
    description: 'Folder for session files when REACTORY_SESSION_STORE is file-store.',
    defaultValue: '/tmp/sessions',
  },
  {
    key: 'REACTORY_SESSION_REUSE',
    description: 'Set to false to create a new session at every sign-in.',
    defaultValue: 'true',
  },
  {
    key: 'REACTORY_MAX_SESSIONS_PER_CLIENT',
    description: 'Most sessions a user can have in one application.',
    defaultValue: '10',
  },
  {
    key: 'REACTORY_MAX_TOTAL_SESSIONS',
    description: 'Most sessions a user can have across all applications.',
    defaultValue: '50',
  },
  {
    key: 'REACTORY_ROUTE_ACCESS',
    description: 'Extra route access rules, as JSON. They override the rules from the client configurations.',
  },
  {
    key: 'PAYMENT_PAYU_IP_ALLOWLIST',
    description: 'Comma-separated addresses that may call the PayU payment route. When empty, any address may call it.',
  },
  {
    key: 'REACTORY_DISABLED_AUTH_PROVIDERS',
    description: 'Comma-separated sign-in providers to turn off.',
  },
  {
    key: 'OAUTH_APP_ID',
    description: 'Microsoft application id used for calendar and profile access.',
  },
  {
    key: 'OAUTH_APP_PASSWORD',
    description: 'Microsoft application password used for calendar and profile access.',
    secret: true,
  },
  {
    key: 'OAUTH_SCOPES',
    description: 'Microsoft permissions requested for calendar and profile access.',
  },
  {
    key: 'OAUTH_REDIRECT_URI',
    description: 'Older name for MICROSOFT_OAUTH_REDIRECT_URI.',
  },
  {
    key: 'MICROSOFT_CLIENT_ID',
    description: 'Client id of the Microsoft sign-in application.',
  },
  {
    key: 'MICROSOFT_CLIENT_SECRET',
    description: 'Client secret of the Microsoft sign-in application.',
    secret: true,
  },
  {
    key: 'MICROSOFT_TENANT_ID',
    description: 'Microsoft tenant that may sign in.',
    defaultValue: 'common',
  },
  {
    key: 'MICROSOFT_OAUTH_REDIRECT_URI',
    description: 'URL Microsoft sends users back to after sign-in.',
    defaultValue: 'http://localhost:4000/auth/microsoft/openid/complete/',
  },
  {
    key: 'MICROSOFT_OAUTH_ALLOW_HTTP_REDIRECT',
    description: 'Set to true to allow a Microsoft redirect URL that uses plain HTTP.',
  },
  {
    key: 'GOOGLE_CLIENT_ID',
    description: 'Client id of the Google OAuth application.',
  },
  {
    key: 'GOOGLE_CLIENT_SECRET',
    description: 'Client secret of the Google OAuth application.',
    secret: true,
  },
  {
    key: 'GOOLGE_CALLBACK_URL',
    description: 'URL Google sends users back to after sign-in. The name is spelled this way in the code.',
    defaultValue: 'http://localhost:4000/auth/google/callback',
  },
  {
    key: 'GOOGLE_OAUTH_SCOPE',
    description: 'Google permissions requested at sign-in.',
    defaultValue: 'openid email profile',
  },
  {
    key: 'GITHUB_CLIENT_ID',
    description: 'Client id of the GitHub sign-in application.',
  },
  {
    key: 'GITHUB_CLIENT_SECRET',
    description: 'Client secret of the GitHub sign-in application.',
    secret: true,
  },
  {
    key: 'GITHUB_CLIENT_CALLBACK_URL',
    description: 'URL GitHub sends users back to after sign-in.',
    defaultValue: 'http://localhost:4000/auth/github/callback',
  },
  {
    key: 'GITHUB_OAUTH_SCOPE',
    description: 'GitHub permissions requested at sign-in.',
    defaultValue: 'user:email,read:user',
  },
  {
    key: 'FACEBOOK_APP_ID',
    description: 'Client id of the Facebook sign-in application.',
  },
  {
    key: 'FACEBOOK_APP_SECRET',
    description: 'Client secret of the Facebook sign-in application.',
    secret: true,
  },
  {
    key: 'FACEBOOK_APP_CALLBACK_URL',
    description: 'URL Facebook sends users back to after sign-in.',
    defaultValue: 'http://localhost:4000/auth/facebook/callback',
  },
  {
    key: 'FACEBOOK_OAUTH_SCOPE',
    description: 'Facebook permissions requested at sign-in.',
    defaultValue: 'email,public_profile',
  },
  {
    key: 'LINKEDIN_CLIENT_ID',
    description: 'Client id of the LinkedIn sign-in application.',
  },
  {
    key: 'LINKEDIN_CLIENT_SECRET',
    description: 'Client secret of the LinkedIn sign-in application.',
    secret: true,
  },
  {
    key: 'LINKEDIN_CALLBACK_URL',
    description: 'URL LinkedIn sends users back to after sign-in.',
    defaultValue: 'http://localhost:4000/auth/linkedin/callback',
  },
  {
    key: 'LINKEDIN_OAUTH_SCOPE',
    description: 'LinkedIn permissions requested at sign-in.',
    defaultValue: 'openid,profile,email',
  },
  {
    key: 'OKTA_CLIENT_ID',
    description: 'Client id of the Okta sign-in application.',
  },
  {
    key: 'OKTA_CLIENT_SECRET',
    description: 'Client secret of the Okta sign-in application.',
    secret: true,
  },
  {
    key: 'OKTA_DOMAIN',
    description: 'Okta domain users sign in with.',
    defaultValue: 'your-domain.okta.com',
  },
  {
    key: 'OKTA_ISSUER',
    description: 'Okta issuer URL. Built from OKTA_DOMAIN when not set.',
  },
  {
    key: 'OKTA_CALLBACK_URL',
    description: 'URL Okta sends users back to after sign-in.',
    defaultValue: 'http://localhost:4000/auth/okta/callback',
  },

  // Databases
  {
    key: 'MONGOOSE',
    description: 'MongoDB connection string for the main database. Contains credentials.',
    secret: true,
  },
  {
    key: 'MONGO_USER',
    description: 'MongoDB user name, used when MONGOOSE does not include one.',
  },
  {
    key: 'MONGO_PASSWORD',
    description: 'MongoDB password, used when MONGOOSE does not include one.',
    secret: true,
  },
  {
    key: 'MONGO_HOST',
    description: 'MongoDB host name, used when MONGOOSE does not include one.',
    defaultValue: 'localhost',
  },
  {
    key: 'MONGO_PORT',
    description: 'MongoDB port, used when MONGOOSE does not include one.',
    defaultValue: '27017',
  },
  {
    key: 'MONGO_DB',
    description: 'MongoDB database name, used when MONGOOSE does not include one.',
  },
  {
    key: 'REACTORY_MONGO_USER',
    description: 'MongoDB user name for the data tools. Overrides the one in MONGOOSE.',
  },
  {
    key: 'REACTORY_MONGO_PASSWORD',
    description: 'MongoDB password for the data tools. Overrides the one in MONGOOSE.',
    secret: true,
  },
  {
    key: 'REACTORY_MONGO_HOST',
    description: 'MongoDB host name for the data tools. Overrides the one in MONGOOSE.',
  },
  {
    key: 'REACTORY_MONGO_PORT',
    description: 'MongoDB port for the data tools. Overrides the one in MONGOOSE.',
  },
  {
    key: 'REACTORY_MONGO_DB',
    description: 'MongoDB database name for the data tools. Overrides the one in MONGOOSE.',
  },
  {
    key: 'REACTORY_MONGO_TLS',
    description: 'Set to true or false to turn TLS for MongoDB on or off. The connection string decides when not set.',
  },
  {
    key: 'REACTORY_MONGO_CA_FILE',
    description: 'Path of the certificate authority file used to verify the MongoDB server.',
  },
  {
    key: 'REACTORY_MONGO_RETRY_WRITES',
    description: 'Set to true or false to turn retryable MongoDB writes on or off.',
  },
  {
    key: 'REACTORY_POSTGRES_HOST',
    description: 'PostgreSQL host name.',
    defaultValue: 'localhost',
  },
  {
    key: 'REACTORY_POSTGRES_PORT',
    description: 'PostgreSQL port.',
    defaultValue: '5432',
  },
  {
    key: 'REACTORY_POSTGRES_USER',
    description: 'PostgreSQL user name.',
    defaultValue: 'reactory',
  },
  {
    key: 'REACTORY_POSTGRES_PASSWORD',
    description: 'PostgreSQL password.',
    secret: true,
  },
  {
    key: 'REACTORY_POSTGRES_DB',
    description: 'PostgreSQL database name.',
    defaultValue: 'reactory',
  },
  {
    key: 'REACTORY_POSTGRES_SSL',
    description: 'TLS mode for PostgreSQL connections.',
    defaultValue: 'disable',
  },
  {
    key: 'REACTORY_POSTGRES_CA_FILE',
    description: 'Path of the certificate authority file used to verify the PostgreSQL server.',
  },
  {
    key: 'REACTORY_POSTGRES_URL',
    description: 'PostgreSQL connection string. Contains credentials.',
    secret: true,
  },
  {
    key: 'REACTORY_POSTGRES_SYNCHRONIZE',
    description: 'Set to true to let TypeORM change the database schema to match the models.',
  },
  {
    key: 'REACTORY_RUN_MIGRATIONS_ON_START',
    description: 'Set to true to run pending database migrations at startup.',
  },
  {
    key: 'REACTORY_TENANT_BACKFILL_KEY',
    description: 'Client key given to existing rows by the tenancy migration.',
    defaultValue: 'reactory',
    secret: false,
  },
  {
    key: 'POSTGRES_DB_HOST',
    description: 'Older name for REACTORY_POSTGRES_HOST, used when that is not set.',
  },
  {
    key: 'POSTGRES_DB_PORT',
    description: 'Older name for REACTORY_POSTGRES_PORT, used when that is not set.',
  },
  {
    key: 'POSTGRES_USER',
    description: 'Older name for REACTORY_POSTGRES_USER, used when that is not set.',
  },
  {
    key: 'POSTGRES_PASSWORD',
    description: 'Older name for REACTORY_POSTGRES_PASSWORD, used when that is not set.',
    secret: true,
  },
  {
    key: 'POSTGRES_DB',
    description: 'Older name for REACTORY_POSTGRES_DB, used when that is not set.',
  },
  {
    key: 'POSTGRES_URL',
    description: 'PostgreSQL connection string, used when REACTORY_POSTGRES_URL is not set. Contains credentials.',
    secret: true,
  },
  {
    key: 'REACTORY_MYSQL_URL',
    description: 'MySQL connection string for the SQL tools. Contains credentials.',
    secret: true,
  },
  {
    key: 'MYSQL_URL',
    description: 'MySQL connection string, used when REACTORY_MYSQL_URL is not set. Contains credentials.',
    secret: true,
  },
  {
    key: 'REACTORY_MSSQL_URL',
    description: 'SQL Server connection string for the SQL tools. Contains credentials.',
    secret: true,
  },
  {
    key: 'MSSQL_URL',
    description: 'SQL Server connection string, used when REACTORY_MSSQL_URL is not set. Contains credentials.',
    secret: true,
  },
  {
    key: 'REACTORY_REDIS_HOST',
    description: 'Redis host name.',
    defaultValue: 'localhost',
  },
  {
    key: 'REACTORY_REDIS_PORT',
    description: 'Redis port.',
    defaultValue: '6379',
  },
  {
    key: 'REACTORY_REDIS_PASSWORD',
    description: 'Redis password.',
    secret: true,
  },
  {
    key: 'REACTORY_REDIS_DB',
    description: 'Redis database number.',
    defaultValue: '0',
  },
  {
    key: 'USE_REDIS_CACHE',
    description: 'Set to true to keep context values in Redis instead of the database.',
  },
  {
    key: 'REACTORY_PURGE_SESSION_CACHE_ON_STARTUP',
    description: 'Set to true to clear cached sessions from Redis at startup.',
  },

  // Search and location
  {
    key: 'REACTORY_SEARCH_PROVIDER',
    description: 'Search engine to use.',
    defaultValue: 'meilisearch',
  },
  {
    key: 'REACTORY_SEARCH_HOST',
    description: 'Host of the search engine.',
  },
  {
    key: 'REACTORY_SEARCH_NODES',
    description: 'Comma-separated nodes of the search engine.',
  },
  {
    key: 'REACTORY_SEARCH_API_KEY',
    description: 'API key for the search engine.',
    secret: true,
  },
  {
    key: 'REACTORY_SEARCH_USERNAME',
    description: 'User name for the search engine.',
  },
  {
    key: 'REACTORY_SEARCH_PASSWORD',
    description: 'Password for the search engine.',
    secret: true,
  },
  {
    key: 'MEILISEARCH_HOST',
    description: 'Meilisearch URL, used when REACTORY_SEARCH_HOST is not set.',
    defaultValue: 'http://localhost:7700',
  },
  {
    key: 'MEILISEARCH_MASTER_KEY',
    description: 'Meilisearch master key, used when REACTORY_SEARCH_API_KEY is not set.',
    secret: true,
  },
  {
    key: 'ELASTICSEARCH_NODE',
    description: 'Elasticsearch node URL.',
  },
  {
    key: 'ELASTICSEARCH_HOST',
    description: 'Elasticsearch URL, used when ELASTICSEARCH_NODE is not set.',
  },
  {
    key: 'ELASTICSEARCH_API_KEY',
    description: 'Elasticsearch API key.',
    secret: true,
  },
  {
    key: 'ELASTICSEARCH_USERNAME',
    description: 'Elasticsearch user name.',
  },
  {
    key: 'ELASTICSEARCH_PASSWORD',
    description: 'Elasticsearch password.',
    secret: true,
  },
  {
    key: 'GOOGLE_MAPS_API_KEY',
    description: 'Google Maps API key used to look up addresses.',
    secret: true,
  },

  // Workflows
  {
    key: 'WORKFLOW_PERSISTENCE_PROVIDER',
    description: 'Where workflow state is stored: mongo, postgres or sqlite.',
    defaultValue: 'mongo',
  },
  {
    key: 'WORKFLOW_POSTGRES_URL',
    description: 'PostgreSQL connection string for workflow state. Contains credentials.',
    secret: true,
  },
  {
    key: 'WORKFLOW_SQLITE_PATH',
    description: 'Path of the SQLite file for workflow state.',
  },
  {
    key: 'WORKFLOW_CLUSTER_MODE',
    description: 'Set to true when several server processes share the work, so that Redis locks and queues are used.',
  },
  {
    key: 'WORKFLOW_RETENTION_DAYS',
    description: 'Days to keep finished workflow instances. The clean-up is off when not set.',
  },
  {
    key: 'WORKFLOW_RETENTION_SWEEP_INTERVAL_MS',
    description: 'Time in milliseconds between clean-ups of finished workflow instances. At least 60000.',
    defaultValue: '21600000',
  },
  {
    key: 'WORKFLOW_STATS_CACHE_MS',
    description: 'Time in milliseconds that workflow statistics are cached.',
    defaultValue: '30000',
  },
  {
    key: 'WORKFLOW_TERMINATION_OUTBOX',
    description: 'Path of the file that records workflows interrupted by a shutdown.',
  },
  {
    key: 'REACTORY_SCHEDULE_LOCK_TTL_MS',
    description: 'Time in milliseconds before the lock on a scheduled workflow expires.',
    defaultValue: '600000',
  },
  {
    key: 'REACTORY_WORKFLOW_ARCHIVE_DAYS',
    description: 'Days to keep archived workflow runs.',
    defaultValue: '30',
  },
  {
    key: 'REACTORY_WORKFLOW_ARCHIVE_ROOT',
    description: 'Folder that holds archived workflow runs.',
  },

  // Secrets, access and limits for workflows users define themselves.
  // docs/ENVIRONMENT_CONFIGURATION.md sections 6 to 11 describe them;
  // docs/USER_WORKFLOWS_ROLLOUT.md says what to set before an upgrade.
  {
    key: 'REACTORY_SECRET_KEYS',
    description: 'Keyring for secrets stored for users, such as keychain entries: comma-separated kid:key pairs, the first one active. Losing it makes every stored secret unrecoverable.',
    secret: true,
  },
  {
    key: 'REACTORY_CREDENTIAL_KEY',
    description: 'Key used to encrypt stored credentials. Used as the only secret key (id default) when REACTORY_SECRET_KEYS is not set. Credentials stored with the previous key cannot be read after a change.',
    secret: true,
  },
  {
    key: 'REACTORY_DEV_WORKFLOWS',
    description: 'Whether the development workflows (namespace reactory-dev) are registered: enabled or disabled. When not set they are registered unless NODE_ENV is production. An unrecognised value means disabled.',
  },
  {
    key: 'REACTORY_WORKFLOW_PLATFORM_ACCESS',
    description: 'Who may view and start a platform workflow that sets no roles: legacy-open (any signed-in user) or restricted (workflow administrators only). An unrecognised value means restricted.',
    defaultValue: 'legacy-open',
  },
  {
    key: 'REACTORY_WORKFLOW_RESTRICTED_MAX_WHILE_ITERATIONS',
    description: 'Most iterations a while loop may run in a workflow a user wrote. A longer loop stops the run.',
    defaultValue: '1000',
  },
  {
    key: 'REACTORY_WORKFLOW_RESTRICTED_MAX_FOREACH_ITEMS',
    description: 'Most items a for_each loop may take in a workflow a user wrote. A longer list stops the run.',
    defaultValue: '1000',
  },
  {
    key: 'REACTORY_WORKFLOW_OUTBOUND_TIMEOUT_MS',
    description: 'Default and longest time in milliseconds for one api_call in a workflow a user wrote, DNS and redirects included.',
    defaultValue: '30000',
  },
  {
    key: 'REACTORY_WORKFLOW_OUTBOUND_MAX_RESPONSE_BYTES',
    description: 'Largest response body in bytes an api_call accepts in a workflow a user wrote.',
    defaultValue: '5242880',
  },
  {
    key: 'REACTORY_WORKFLOW_RESTRICTED_MAX_DELAY_MS',
    description: 'Longest wait in milliseconds a delay step may ask for in a workflow a user wrote. A longer one fails the step.',
    defaultValue: '2592000000',
  },
  {
    key: 'REACTORY_WORKFLOW_RESTRICTED_REGEX_TIMEOUT_MS',
    description: 'Longest time in milliseconds one pattern test may run in a workflow a user wrote.',
    defaultValue: '100',
  },
  {
    key: 'REACTORY_WORKFLOW_DELAY_DURABLE_THRESHOLD_MS',
    description: 'Delays longer than this many milliseconds sleep in the workflow engine instead of in memory, so they survive a restart. 0 makes every delay durable.',
    defaultValue: '60000',
  },
  {
    key: 'REACTORY_SCHEDULE_SYNC_INTERVAL_MS',
    description: 'Time in milliseconds between two passes that load workflow schedules changed on other servers. 0 turns the periodic pass off.',
    defaultValue: '30000',
  },
  {
    key: 'REACTORY_WORKFLOW_DEFINITION_SYNC_INTERVAL_MS',
    description: 'Time in milliseconds between two passes that load workflow definitions users published on other servers. 0 turns the periodic pass off.',
    defaultValue: '30000',
  },
  {
    key: 'WORKFLOW_CONTEXT_CACHE_TTL_MS',
    description: 'Time in milliseconds a running workflow reuses the user and client it acts as before reading them again, so role, membership and deletion changes reach running workflows within this time. 0 reads them for every step.',
    defaultValue: '300000',
  },
  {
    key: 'API_BASE_URL',
    description: 'Base URL of the API that the user onboarding workflow calls.',
  },
  {
    key: 'API_TOKEN',
    description: 'Token for the API that the user onboarding workflow calls.',
    secret: true,
  },
  {
    key: 'NOTIFICATION_API_URL',
    description: 'URL of the notification API that the user onboarding workflow calls.',
  },
  {
    key: 'NOTIFICATION_TOKEN',
    description: 'Token for the notification API that the user onboarding workflow calls.',
    secret: true,
  },

  // Language
  {
    key: 'DEFAULT_LOCALE',
    description: 'Language used when the user has not chosen one.',
    defaultValue: 'en',
  },
  {
    key: 'I18N_NS',
    description: 'Comma-separated extra translation namespaces to load.',
  },

  // Privacy and statistics
  {
    key: 'PII_REDACTION_GLOBS',
    description: 'JSON list of rules for personal data to hide in errors and logs.',
  },
  {
    key: 'REDACTION_GLOBS',
    description: 'JSON list of general rules for data to hide in errors and logs.',
  },
  {
    key: 'SANITIZER_DISABLE',
    description: 'Comma-separated scanners to turn off when sensitive values are hidden: creditcard, ssn or jwt.',
  },
  {
    key: 'DO_STORE_STATISTICS',
    description: 'Set to true to store recorded statistics in the database.',
  },

  // Monitoring connections
  {
    key: 'REACTORY_PROMETHEUS_HOST',
    description: 'Prometheus host name.',
    defaultValue: 'localhost',
  },
  {
    key: 'REACTORY_PROMETHEUS_PORT',
    description: 'Prometheus port.',
    defaultValue: '9090',
  },
  {
    key: 'REACTORY_PROMETHEUS_PROTOCOL',
    description: 'Protocol used to reach Prometheus.',
    defaultValue: 'http',
  },
  {
    key: 'REACTORY_LOKI_HOST',
    description: 'Loki host name.',
    defaultValue: 'localhost',
  },
  {
    key: 'REACTORY_LOKI_PORT',
    description: 'Loki port.',
    defaultValue: '3100',
  },
  {
    key: 'REACTORY_LOKI_PROTOCOL',
    description: 'Protocol used to reach Loki.',
    defaultValue: 'http',
  },
  {
    key: 'REACTORY_JAEGER_HOST',
    description: 'Jaeger host name.',
    defaultValue: 'localhost',
  },
  {
    key: 'REACTORY_JAEGER_PORT',
    description: 'Jaeger port.',
    defaultValue: '6831',
  },
  {
    key: 'REACTORY_JAEGER_PROTOCOL',
    description: 'Protocol used to reach Jaeger.',
    defaultValue: 'http',
  },
  {
    key: 'REACTORY_GRAFANA_HOST',
    description: 'Grafana host name.',
    defaultValue: 'localhost',
  },
  {
    key: 'REACTORY_GRAFANA_PORT',
    description: 'Grafana port.',
    defaultValue: '3000',
  },
  {
    key: 'REACTORY_GRAFANA_PROTOCOL',
    description: 'Protocol used to reach Grafana.',
    defaultValue: 'http',
  },
  {
    key: 'REACTORY_GRAFANA_TOKEN',
    description: 'Grafana service account token.',
    secret: true,
  },

  // Desktop installation
  {
    key: 'IS_DESKTOP_INSTALL',
    description: 'Set to true when the server runs inside a desktop installation, which allows access to the local home folder.',
  },
  {
    key: 'REACTOR_DESKTOP_ROOT',
    description: 'Folder, relative to the user home folder, that a desktop installation exposes.',
  },
  {
    key: 'REACTOR_HOME_PATH',
    description: 'Full path of the folder a desktop installation exposes. Takes priority over REACTOR_DESKTOP_ROOT.',
  },
  {
    key: 'ELECTRON_CLIENT_BUILD_PATH',
    description: 'Folder that holds the client build served by the desktop application.',
  },
];

export default env;
