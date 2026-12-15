import cron from '../../../../lib/cron.js';
import config from '../../../../lib/config.js';
import {backup} from '../../../../models/index.js';
import logger from '../../../../lib/logger.js';

/**
 * Monthly backup of all instances.  See backup.backupAll()
 */
const job = cron(config.backup.cron, async () => {
  logger.info('Running backup cron job');
  try {
    await backup.backupAll();
  } catch(e) {
    logger.error('Backup cron job failed', e);
  }
});

export {job}
