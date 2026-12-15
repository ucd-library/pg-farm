import cron from '../../../../lib/cron.js';
import config from '../../../../lib/config.js';
import {passwordRotation} from '../../../../models/index.js';
import logger from '../../../../lib/logger.js';

/**
 * Weekly rotation of instance user passwords.  See passwordRotation.rotateAll()
 */
const job = cron(config.passwordRotation.cron, async () => {
  if( !config.passwordRotation.enabled ) {
    logger.info('Password rotation is disabled, skipping cron job');
    return;
  }
  logger.info('Running password rotation cron job');
  try {
    await passwordRotation.rotateAll();
  } catch(e) {
    logger.error('Password rotation cron job failed', e);
  }
});

/**
 * Rotate instances that were asleep during the weekly rotation once they are running again.
 * See passwordRotation.rotateDue()
 */
let dueRunning = false;
const dueJob = cron(config.passwordRotation.dueCron, async () => {
  if( !config.passwordRotation.enabled || dueRunning ) return;
  dueRunning = true;
  try {
    let summary = await passwordRotation.rotateDue();
    if( summary.rotated || summary.failed || summary.notReady ) {
      logger.info('Due password rotations', summary);
    }
  } catch(e) {
    logger.error('Due password rotation cron job failed', e);
  } finally {
    dueRunning = false;
  }
});

export {job, dueJob}
