import express from 'express';
import bodyParser from 'body-parser';
import cookieParser from 'cookie-parser';
import auth from './controllers/auth/index.js';
import api from './controllers/api.js';
import wellKnown from './controllers/well-known.js';
import {getMetricsText} from './controllers/metrics.js';
import config from '../../lib/config.js';
import logger from '../../lib/logger.js';
import keycloak from '../../lib/keycloak.js';
import {admin, backup} from '../../models/index.js';
import { logReqMiddleware } from '@ucd-lib/logger';
import './lib/cron/index.js';

const app = express();

app.use(logReqMiddleware(logger));

app.use(cookieParser());
app.use(bodyParser.json({ limit: '500kb' }));
app.use(keycloak.setUser);

app.use('/.well-known', wellKnown);

app.get('/metrics', async (req, res) => {
  try {
    res.set('Content-Type', 'text/plain; version=0.0.4');
    res.end(await getMetricsText());
  } catch(e) {
    res.status(500).send({
      error : true,
      message: e.message,
      stack : e.stack
    });
  }
});

auth.register(app);

app.use('/api', api);

app.listen(config.service.port, () => {
  logger.info('PG Farm Admin service listening on port '+config.service.port);
  admin.initSchema()
    .then(() => {
      // resolve backup/restore jobs left running by a prior admin service process
      if( config.k8s.enabled ) return backup.reconcileRunning();
    })
    .catch(e => logger.error('Admin service init failed', e));
});