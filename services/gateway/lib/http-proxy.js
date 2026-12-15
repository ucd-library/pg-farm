import httpProxy from 'http-proxy';
import {database, admin} from '../../models/index.js';
import client from '../../lib/pg-admin-client.js';
import config from '../../lib/config.js';
import logger from '../../lib/logger.js';
import metrics from '../../lib/metrics/index.js';
import {createContext} from '../../lib/context.js';
import {isMetricsRequestAllowed} from './metrics-cidr-allow.js';

const dbRouteRegex = /^\/api\/query\/([-|\w]+)\/([-|\w]+)(\/|\?|$)/;
const swaggerUiRouteRegex = /^\/swagger-ui/;
const metricsRouteRegex = /^\/metrics(\/|$)/;
const adminRoutes = ['/api', '/auth', '/login', '/.well-known'];

let DEFAULT_HOST = 'http://'+config.gateway.http.targetHost;
if( parseInt(config.gateway.http.targetPort) != 80 ) {
  DEFAULT_HOST += ':'+config.gateway.http.targetPort;
}

let proxy;

// constructed once at module scope (not inside init(), which runs once per gateway
// entry point - http.js and https.js both call it in the same process) since
// prom-client throws on duplicate metric registration.
let pgRestQueriesCounter;
if( metrics.enabled ) {
  pgRestQueriesCounter = new metrics.Counter({
    name: 'pgfarm_http_proxy_pgrest_queries_total',
    help: 'Number of PG Rest HTTP queries sent to a PG Farm database',
    registers: [metrics.registry]
  });
}

function init() {
  proxy = httpProxy.createProxyServer({
    ignorePath : true
  });
  proxy.on('error', (err, req, res) => {
    logger.error('HTTP proxy error: ', {
      message: err.message,
      stack: err.stack,
      url: req.originalUrl,
      method: req.method,
      headers: req.headers,
      remoteIp : req.socket.remoteAddress,
      ipAddress : req.ip,
      forwarded : req.ips
    });
    res.status(500).send('Internal server error');
  });
}

async function middleware(req, res) {
  let path = req.originalUrl;
  let host = DEFAULT_HOST;
  let dbRouteMatch = path.match(dbRouteRegex);
  let swaggerUiMatch = path.match(swaggerUiRouteRegex);

  if( dbRouteMatch ) {
    let orgName = dbRouteMatch[1];
    let dbName = dbRouteMatch[2];
    path = path.replace(dbRouteRegex, '/');
    if( orgName === '_' ) {
      orgName = null;
    }

    let ctx = await createContext({
      organization : orgName,
      database : dbName,
      corkTraceId : req.corkTraceId
    });

    // let db = await database.get(dbName, orgName);
    host = 'http://'+ctx.database.pgrest_hostname+':'+config.pgRest.port;

    // anonymous requests are only allowed if the public user (PostgREST anon role)
    // is enabled for the instance.  Reject early so we don't wake a sleeping instance
    // just to have PostgREST return a 401.  CORS preflight (OPTIONS) requests never
    // include the Authorization header, so they are always passed through.
    if( req.method !== 'OPTIONS' && !req.headers.authorization ) {
      let publicEnabled = await client.isPublicUserEnabled(ctx.instance.instance_id);
      if( !publicEnabled ) {
        res.status(401).json({
          code : 'PGFARM401',
          message : 'Anonymous access is disabled for this database. Provide a bearer token in the Authorization header.',
          details : null,
          hint : 'See /docs/http-rest-api for authentication details'
        });
        return;
      }
    }

    // if the instance is marked as RUN in the db but is actually down,
    // it's up the the health service to start it.
    if( ctx.instance.state === 'ARCHIVE' ) {
      res.status(503).send('Database is archived.  Please reachout to PG Farm support for assistance.');
      return;
    } else if( ctx.instance.state === 'RESTORING' || ctx.instance.state === 'ARCHIVING' ) {
      // do not start the instance (and set it to RUN) while a restore or archive is in progress
      res.status(503).send('Database is currently being '+(ctx.instance.state === 'RESTORING' ? 'restored' : 'archived')+'.  Please try again later.');
      return;
    } else if( ctx.instance.state !== 'RUN' ) {
      try {
        let startResp = await admin.startInstance(ctx);
        if( startResp.starting ) {
          await startResp.pgrest;
        }
      } catch(e) {
        logger.error('Error starting instance: ', e);
        res.status(500).send('Error starting instance: '+e.message);
        return;
      }
      
    }

    client.updateDatabaseLastEvent(ctx.database.database_id, 'PGREST_REQUEST')
      .catch(e => logger.error('Error updating database last event: ', e));

    pgRestQueriesCounter?.inc();
  } else if( path.match(/^\/api\/health(\/|$)/) ) {
    path = path.replace(/^\/api\/health/, '/health');
    host = 'http://'+config.healthProbe.host+':'+config.healthProbe.port;
  } else if( path.match(metricsRouteRegex) ) {
    if( !isMetricsRequestAllowed(req.ip) ) {
      return res.status(403).send('Forbidden');
    }
    host = 'http://'+config.admin.host+':'+config.admin.port;
  } else if( adminRoutes.some(route => path.startsWith(route)) ) {
    host = 'http://'+config.admin.host+':'+config.admin.port;
  } else if( swaggerUiMatch ) {
    try {
      let queryUrl = req.query.url;
      if( queryUrl ) {
        let hostname = new URL(queryUrl).hostname;
        if( !config.swaggerUi.allowedDomains.includes(hostname) ) {
          return res.status(403).send('Invalid swagger domain');
        }
      }
      host = 'http://'+config.swaggerUi.host+':'+config.swaggerUi.port;
    } catch(e) {
      return res.status(500).send('Error parsing swagger-ui url');
    }
  }

  logger.debug('HTTP Proxy Request: ', {
    url: req.originalUrl, 
    // method: req.method, 
    // headers: req.headers,
    // remoteIp : req.connection.remoteAddress,
    // ipAddress : req.ip,
    // forwarded : req.ips,
    target : host+path
  });

  proxy.web(req, res, {
    target : host+path
  });
}

export {
  init,
  middleware
}