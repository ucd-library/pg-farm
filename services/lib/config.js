import fs from 'fs';
const env = process.env;

function makeArray(value) {
  if( !value ) return [];
  if( Array.isArray(value) ) return value;
  return value.split(/,|\s/).map((v) => v.trim());
}

// construct the image tag from the build info or env
let BUILD_INFO = {};
let PG_INSTANCE_IMAGE = 'us-west1-docker.pkg.dev/digital-ucdavis-edu/pub/postgres:16'
let BASE_IMAGE;
if( fs.existsSync('/cork-build-info/pgfarm-service.json') ) {
  BUILD_INFO = JSON.parse(fs.readFileSync('/cork-build-info/pgfarm-service.json'));
  BASE_IMAGE = BUILD_INFO.imageTag;
}
if( env.PG_INSTANCE_IMAGE ) PG_INSTANCE_IMAGE = env.PG_INSTANCE_IMAGE;
if( env.BASE_IMAGE ) BASE_IMAGE = env.BASE_IMAGE;

if( !PG_INSTANCE_IMAGE || !BASE_IMAGE ) {
  if( !process?.versions?.electron ) {
    throw new Error('Missing required image tags via env (PG_INSTANCE_IMAGE and BASE_IMAGE) or build info');
  }
}

const PORT = parseInt(env.PORT || env.SERVICE_PORT || 3000);
let SERVICE_URL = env.SERVICE_URL || 'http://localhost:'+PORT;
if( PORT !== 80 && !SERVICE_URL.match(new RegExp(':'+PORT+'$'))  ) {
  SERVICE_URL = SERVICE_URL+':'+PORT;
}

let PROXIES = [];
if( env.PROXY_DEFINITIONS ) {
  PROXIES = PROXY_DEFINITIONS.split(/,|\s/).map((def) => {
    let [port, targetHost, targetPort] = def.split(':');
    return {port, targetHost, targetPort}
  });
} else {
  PROXIES = [{port: 5432, targetHost : 'postgres', targetPort : 5432}];
}

let serviceAccountExists = false;
if( env.GOOGLE_APPLICATION_CREDENTIALS ) {
  serviceAccountExists = fs.existsSync(env.GOOGLE_APPLICATION_CREDENTIALS);
}

// k8s env collision
let healthProbePort = env.HEALTH_PROBE_PORT || '3000';
if( healthProbePort.match(/^tcp:/) ) {
  healthProbePort = healthProbePort.split(':').pop();
}
let swaggerUiPort = env.SWAGGER_UI_PORT || '8080';
if( swaggerUiPort.match(/^tcp:/) ) {
  swaggerUiPort = swaggerUiPort.split(':').pop();
}

let clientEnv = env.CLIENT_ENV || 'dev';

let clientPort = env.CLIENT_PORT || '3000';
if( clientPort.match(/^tcp:/) ) {
  clientPort = new URL(clientPort).port;
}

let appUrl = env.APP_URL || 'http://localhost:3000';

const config = {

  appUrl,

  caChainPem : env.CA_CHAIN_PEM || '',

  logLevel : env.LOG_LEVEL || 'info',

  metrics : {
    enabled : env.METRICS_ENABLED === 'true',
  },

  service : {
    url : SERVICE_URL,
    port : PORT
  },

  jwt : {
    secret : env.JWT_SECRET || 'secretsecret',
    cookieName : env.JWT_COOKIE_NAME || 'pgfarm-token',
    header : env.JWT_HEADER || 'x-pgfarm-token'
  },

  client : {
    env : clientEnv,
    port : parseInt(clientPort),
    assets : (clientEnv === 'prod') ? 'dist' : 'dev',
    title : 'PG Farm',
    assetsBaseUrl : env.CLIENT_STATIC_ASSETS_BASE_URL || 'https://storage.googleapis.com/application-static-assets',
    appRoutes : ['search', 'db', 'features', 'contact', 'org', 'me', 'native', 'docs'],
    logger : {
      logLevel : env.CLIENT_LOG_LEVEL || 'info',
      logLevels : env.CLIENT_LOG_LEVELS ? JSON.parse(env.CLIENT_LOG_LEVELS) : {},
      reportErrors : {
        enabled : env.CLIENT_ERROR_REPORTING_ENABLED === 'true',
        url : env.CLIENT_ERROR_REPORTING_URL || '',
        key : env.CLIENT_ERROR_REPORTING_KEY || '',
        sourceMapExtension : '.map'
      }
    },
    recaptcha : {
      disabled : env.CLIENT_RECAPTCHA_DISABLED === 'true',
      siteKey : env.CLIENT_RECAPTCHA_SITE_KEY || '',
      secretKey : env.CLIENT_RECAPTCHA_SECRET_KEY || ''
    },
    systemSchemas : ['topology', 'pg_toast'],
    schemaDescriptions : {
      api : {
        short : 'This schema is accessible via the PostgREST API',
      },
      public : {
        short : 'This is the default schema for PostgreSQL',
      }
    },
    buildInfo: {
      remote: BUILD_INFO.remote,
      commit: BUILD_INFO.commit,
      tag: BUILD_INFO.tag,
      branch: BUILD_INFO.branch,
      name: BUILD_INFO.name,
      date: BUILD_INFO.date,
      imageTag: BUILD_INFO.imageTag
    }
  },

  smtp: {
    host : env.SMTP_HOST || 'smtp.lib.ucdavis.edu',
    port : env.SMTP_PORT || 25,
    secure : env.SMTP_SECURE === 'true',
    adminEmail : env.SMTP_ADMIN_EMAIL,
    fromEmail : env.SMTP_FROM_EMAIL || 'no-reply@library.ucdavis.edu'
  },

  gateway : {
    pg : {
      host : env.GATEWAY_PG_PROXY_HOST || 'pg-proxy',
      port : env.GATEWAY_PG_PROXY_PORT || 5432
    },
    http : {
      targetHost : env.GATEWAY_HTTP_PROXY_TARGET_HOST || 'client',
      targetPort : env.GATEWAY_HTTP_PROXY_TARGET_PORT || 3000,
      enabled : env.GATEWAY_HTTP_ENABLED === 'true',
      port : 80
    },
    https : {
      port : 443,
      certFolder : env.GATEWAY_HTTPS_CERT_FOLDER || '/etc/pgfarm/certs'
    },
    cidrDeny : {
      enabled : env.GATEWAY_CIDR_DENY_ENABLED === 'true',
      listFile : env.GATEWAY_CIDR_DENY_LIST_FILE || '/etc/pgfarm/cidr-deny-list.txt',
    }
  },

  backup : {
    // monthly, 1am on the first of the month
    cron : env.BACKUP_CRON || '0 1 1 * *',
    // default pgfarm owned bucket
    bucket : env.BACKUP_BUCKET || 'app-database-backups',
    // custom buckets must be in this GCS location (no ingress/egress cost)
    region : (env.BACKUP_REGION || 'us-central1').toUpperCase(),
    // instances larger than this are skipped unless a custom bucket is set
    maxSizeGb : parseInt(env.BACKUP_MAX_SIZE_GB || 50),
    // number of monthly backups kept in the default bucket
    retentionMonths : parseInt(env.BACKUP_RETENTION_MONTHS || 3),
    // number of instances backed up at the same time by the monthly cron
    concurrency : parseInt(env.BACKUP_CONCURRENCY || 2),
    // instance admins can run on demand backups once per this many hours
    userRateLimitHours : parseInt(env.BACKUP_USER_RATE_LIMIT_HOURS || 24),
    // max time a backup/restore job can run
    jobTimeoutHours : parseInt(env.BACKUP_JOB_TIMEOUT_HOURS || 12),
    // poll interval for job status
    jobPollInterval : parseInt(env.BACKUP_JOB_POLL_INTERVAL || 15000),
    // google service account the backup jobs run as.  Users grant this account access to custom buckets
    serviceAccount : env.BACKUP_SERVICE_ACCOUNT || 'pgfarm-backup@'+(env.GC_PROJECT_ID || 'pgfarm-419213')+'.iam.gserviceaccount.com',
    // k8s service account bound to the backup google service account via workload identity
    ksa : env.BACKUP_KSA || 'pgfarm-backup-ksa',
    // admin service gcloud commands that validate custom buckets impersonate the backup service account
    impersonate : env.BACKUP_IMPERSONATE ? env.BACKUP_IMPERSONATE === 'true' : true,
    // storage class for the throw away job disk.  empty uses the cluster default
    storageClass : env.BACKUP_STORAGE_CLASS || '',
    // throw away disk size = (db size * diskSizeFactor) + diskHeadroomGb, minimum diskMinGb
    diskSizeFactor : parseFloat(env.BACKUP_DISK_SIZE_FACTOR || 1.1),
    diskHeadroomGb : parseInt(env.BACKUP_DISK_HEADROOM_GB || 5),
    diskMinGb : parseInt(env.BACKUP_DISK_MIN_GB || 10),
  },

  // weekly rotation of instance user passwords.  See models/password-rotation.js
  passwordRotation : {
    enabled : env.PASSWORD_ROTATION_ENABLED ? env.PASSWORD_ROTATION_ENABLED === 'true' : true,
    // weekly, 3am Sunday (America/Los_Angeles)
    cron : env.PASSWORD_ROTATION_CRON || '0 3 * * 0',
    // instances asleep during the weekly rotation are rotated by this sweep once running again
    dueCron : env.PASSWORD_ROTATION_DUE_CRON || '*/10 * * * *',
    // number of instances rotated at the same time
    concurrency : parseInt(env.PASSWORD_ROTATION_CONCURRENCY || 2)
  },

  // Keycloak configuration
  oidc : {
    tokenCacheTTL : env.OIDC_TOKEN_CACHE_TTL || 1000*60*5,
    baseUrl : env.OIDC_BASE_URL || 'https://auth.library.ucdavis.edu/realms/pg-farm',
    adminProxyUrl : env.OIDC_ADMIN_PROXY_URL || '', // optional URL to proxy Keycloak admin API requests through (e.g. for k8s in-cluster access)
    clientId : env.OIDC_CLIENT_ID || '',
    secret : env.OIDC_SECRET || '',
    scopes : env.OIDC_SCOPES || 'identityProvider roles openid profile email',
    roleIgnoreList : [],
    loginPath : env.PGFARM_LOGIN_PATH || '/login',
    logoutPath : env.PGFARM_LOGOUT_PATH || '/auth/logout',
    // Service account used for Keycloak admin API (manage-users role required)
    adminClientId : env.KEYCLOAK_ADMIN_CLIENT_ID || '',
    adminSecret : env.KEYCLOAK_ADMIN_SECRET || ''
  },

  gc : {
    projectId : env.GC_PROJECT_ID || 'pgfarm-419213',
    gke : {
      zone : env.GKE_ZONE || 'us-central1-c',
    },
    keyFilename : env.GOOGLE_APPLICATION_CREDENTIALS || '/etc/google/service-account.json',
    serviceAccountExists,
    contactFormUrl : env.GOOGLE_FORM_URL
  },

  k8s : {
    enabled : env.K8S_DISABLED === 'true' ? false : true,
    platform : env.K8S_PLATFORM || 'gke',
    cluster : env.K8S_CLUSTER || 'pgfarm',
    region : env.K8S_REGION || 'us-central1-c',
  },

  admin : {
    host : env.ADMIN_HOST || 'admin',
    port : env.ADMIN_PORT || 3000
  },

  adminDb : {
    username : env.PG_USERNAME || 'postgres',
    password : env.PG_PASSWORD || 'postgres',
    database : env.PG_DATABASE || 'postgres',
    schema : env.PG_SCHEMA || 'pgfarm',
    port : env.PG_PORT || 5432,
    host : env.PG_HOST || 'admin-db',

    tables : {
      get ORGANIZATION() { return config.adminDb.schema+'.organization' },
      get USER() { return config.adminDb.schema+'.user' },
      get INSTANCE() { return config.adminDb.schema+'.instance' },
      get DATABASE() { return config.adminDb.schema+'.database' },
      get DATABASE_FEATURED() { return config.adminDb.schema+'.database_featured' },
      get USER_TOKEN() { return config.adminDb.schema+'.user_token' },
      get INSTANCE_USER() { return config.adminDb.schema+'.instance_user' },
      get INSTANCE_CONFIG() { return config.adminDb.schema+'.k8s_config_property' },
      get SERVICE_ACCOUNT() { return config.adminDb.schema+'.service_account' },
      get INSTANCE_BACKUP() { return config.adminDb.schema+'.instance_backup' },
      get INSTANCE_BACKUP_CONFIG() { return config.adminDb.schema+'.instance_backup_config' },
      get INSTANCE_PASSWORD_ROTATION() { return config.adminDb.schema+'.instance_password_rotation' }
    },
    views : {
      get INSTANCE() { return config.adminDb.schema+'.instance_view' },
      get INSTANCE_DATABASE() { return config.adminDb.schema+'.instance_database' },
      get INSTANCE_DATABASE_FEATURED() { return config.adminDb.schema+'.instance_database_featured' },
      get INSTANCE_DATABASE_USERS() { return config.adminDb.schema+'.instance_database_user' },
      get DATABASE_EVENT() { return config.adminDb.schema+'.database_last_event_view' },
      get ORGANIZATION_USER() { return config.adminDb.schema+'.organization_user' },
      get ORGANIZATION_DATABASE_COUNT() { return config.adminDb.schema+'.organization_with_db_count' }
    }
  },

  pgInstance : {
    name : env.PG_INSTANCE_NAME || '', // set for running pg instances
    organization : env.PG_INSTANCE_ORGANIZATION || null, // set for running pg instances
    port : 5432,
    image : PG_INSTANCE_IMAGE,
    adminRole : 'postgres',
    adminInitPassword : env.PG_INSTANCE_ADMIN_INIT_PASSWORD || 'postgres',
    publicRole : {
      username : env.PG_INSTANCE_PUBLIC_ROLE || 'pgfarm-public',
      password : env.PG_INSTANCE_PUBLIC_PASSWORD || 'go-aggies',
    },
    shutdownCron : env.PG_INSTANCE_SHUTDOWN_CRON || '0 */1 * * *',
    states : {
      CREATING : 'CREATING',
      RUN : 'RUN',
      STOPPING : 'STOPPING',
      SLEEP : 'SLEEP',
      ARCHIVE : 'ARCHIVE',
      ARCHIVING : 'ARCHIVING',
      RESTORING : 'RESTORING'
    },
    availableStates : {
      'ALWAYS' : -1,
      'HIGH' : (1000 * 60 * 60 * 24 * 30), // 30 days
      'MEDIUM' : (1000 * 60 * 60 * 24 * 7), // 7 days
      'LOW' : (1000 * 60 * 60 * 12) // 12 hours
    }
  },

  pgRest : {
    image : BASE_IMAGE,
    authenticator : {
      username : env.PG_REST_AUTHENTICATOR_USERNAME || 'pgfarm-authenticator'
    },
    schema : env.PG_REST_SCHEMA || 'api',
    port : env.PG_REST_PORT || 3000,
  },

  pgHelper : {
    image : BASE_IMAGE,
    port : env.PG_HELPER_PORT || 3000,
    // requests from the admin service to the pg-helper sidecar are signed with an ed25519 key.
    // The admin service has the private key, instance pods only get the public key(s).
    signing : {
      // private key PEM, or a file containing it (k8s secret mount).  Admin service only.
      privateKey : env.PG_HELPER_SIGNING_KEY || '',
      privateKeyFile : env.PG_HELPER_SIGNING_KEY_FILE || '/etc/pgfarm/pg-helper-signing/private.pem',
      // public key PEM(s) accepted by the sidecar.  Multiple keys allow key rotation.  When
      // empty, the admin service derives the public key from the private key.
      publicKeys : env.PG_HELPER_PUBLIC_KEYS || '',
      // max clock skew allowed for signed requests
      maxSkewMs : parseInt(env.PG_HELPER_SIGNING_MAX_SKEW_MS || 60000)
    }
  },

  // Proxy configuration
  proxy: {
    definitions : PROXIES,
    autoStartInstances : (env.AUTO_START_INSTANCES === 'true'),
    tls : {
      enabled : env.PROXY_TLS_ENABLED === 'true', // Enable TLS
      key : env.PROXY_TLS_KEY || '/etc/pg-farm/proxy-tls-key.pem', // Path to TLS key
      cert : env.PROXY_TLS_CERT || '/etc/pg-farm/proxy-tls-cert.pem', // Path to TLS cert
    },

    // port: env.PROXY_PORT || 5432, // Port to listen on
    // targetHost: env.PROXY_TARGET_HOST || 'postgres', // Host to listen on
    targetPort: env.PROXY_TARGET_PORT || 5432, // Port to listen on
    password : {
      type : env.PROXY_PASSWORD_TYPE || 'pg', // 'static' or 'pg'
      static : env.PROXY_PASSWORD_STATIC || 'postgres', // Static password to use
      pg : {
        host : env.PROXY_PASSWORD_PG_HOST || 'postgres', // Host to connect to
        port : env.PROXY_PASSWORD_PG_PORT || 5432, // Port to connect to
        user : env.PROXY_PASSWORD_PG_USER || 'postgres', // User to connect as
        password : env.PROXY_PASSWORD_PG_PASSWORD || 'postgres', // Password to use
        database : env.PROXY_PASSWORD_PG_DATABASE || 'postgres', // Database to connect to
        table : env.PROXY_PASSWORD_PG_TABLE || 'users_auth', // Table to query
      }
    },
    debug : env.PROXY_DEBUG === 'true' // Enable debug logging
  },

  swaggerUi : {
    host : env.SWAGGER_UI_HOST || 'swagger-ui',
    port : swaggerUiPort,
    basePath : env.SWAGGER_UI_BASE_PATH || '/swagger-ui',
    testingDomain : env.SWAGGER_UI_TESTING_DOMAIN || '',
    allowedDomains : env.SWAGGER_UI_ALLOWED_DOMAINS ? makeArray(env.SWAGGER_UI_ALLOWED_DOMAINS) : ['localhost', 'pgfarm.local', new URL(appUrl).hostname]
  },

  healthProbe : {
    port : parseInt(healthProbePort),
    host : env.HEALTH_PROBE_HOSTNAME || 'health-probe',
    interval : env.HEALTH_PROBE_INTERVAL || 1000*10,
  },

  ucdIamApi : {
    url : env.UCD_IAM_API_URL || 'https://iet-ws.ucdavis.edu/api/iam',
    key : env.UCD_IAM_API_KEY || '',
    version: env.UCD_IAM_API_VERSION || '1.0',
  },

}

export default config;
