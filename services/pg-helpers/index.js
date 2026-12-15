import config from '../lib/config.js';
import logger from '../lib/logger.js';
import { createApp } from './lib/app.js';

/**
 * PG Helper sidecar.  Runs next to the postgres container in every instance pod and applies
 * changes that need the postgres superuser over the local unix socket.  See lib/app.js
 */
const app = createApp();

app.listen(config.pgHelper.port, () => {
  logger.info('Pg Helper service started on port '+config.pgHelper.port);
});
