import client from '../lib/pg-admin-client.js';
import logger from '../lib/logger.js';
import config from '../lib/config.js';
import utils from '../lib/utils.js';
import { getContext, createContext } from '../lib/context.js';

/**
 * @class PasswordRotation
 * @description Weekly rotation of instance user passwords.
 *
 * Running instances are rotated by the cron: every instance user except the public user gets a
 * new password (see instance.syncUsers()), including the postgres superuser and the PostgREST
 * authenticator.  PostgREST is restarted to pick up the new authenticator password.
 *
 * Sleeping instances are not woken.  They are marked due and rotated by rotateDue() once they
 * are running again.  Archived instances are skipped.
 */
class PasswordRotation {

  /**
   * @method rotate
   * @description rotate the passwords of a running instance and record the result
   *
   * @param {String|Object} ctx context object or id, with instance
   * @param {Object} opts
   * @param {Boolean} opts.restartPgRest passed to instance.syncUsers().  Default restarts
   * PostgREST since the authenticator password changes.
   *
   * @returns {Promise<Object>} instance.syncUsers() result
   */
  async rotate(ctx, opts={}) {
    ctx = getContext(ctx);
    let instanceId = ctx.instance.instance_id;
    let now = new Date();

    try {
      let result = await this.models.instance.syncUsers(ctx, {
        rotate : true,
        restartPgRest : opts.restartPgRest
      });
      await client.updatePasswordRotation(instanceId, {
        due : false,
        rotatedAt : now,
        lastAttemptAt : now,
        lastError : null
      });
      logger.info('Rotated instance passwords', ctx.logSignal);
      return result;
    } catch(e) {
      await client.updatePasswordRotation(instanceId, {
        lastAttemptAt : now,
        lastError : e.message
      });
      throw e;
    }
  }

  /**
   * @method rotateDue
   * @description rotate instances that were asleep during the weekly rotation and are running
   * again.  Run by the admin service on a short interval (config.passwordRotation.dueCron).
   * Instances are woken by the gateway, which has no signing key, so the rotation can't happen
   * as part of the start.  Failures are recorded and the instance stays due.
   *
   * Instances are set to RUN before the pod accepts connections, instances that don't answer
   * yet are left for the next sweep.
   *
   * @returns {Promise<Object>} {rotated, failed, notReady}
   */
  async rotateDue() {
    let summary = {rotated: 0, failed: 0, notReady: 0};
    let instances = await client.getPasswordRotationDue();

    for( let instance of instances ) {
      let iCtx;
      try {
        if( !(await utils.isAlive(instance.hostname, instance.port, 2000)) ) {
          summary.notReady++;
          continue;
        }

        iCtx = await this._createContext({
          instance : instance.instance_id,
          organization : instance.organization_id,
          requestor : 'pgfarm:password-rotation-cron'
        });
        logger.info('Password rotation due, rotating', iCtx.logSignal);
        await this.rotate(iCtx);
        summary.rotated++;
      } catch(e) {
        summary.failed++;
        logger.error('Due password rotation failed for instance', {instance: instance.name, error: e.message}, iCtx?.logSignal);
      }
    }

    return summary;
  }

  /**
   * @method rotateAll
   * @description weekly rotation of all instances.  RUN instances are rotated (config.passwordRotation.concurrency
   * at a time), SLEEP instances are marked due, everything else is skipped.
   *
   * @param {Object} ctx optional base context
   *
   * @returns {Promise<Object>} {total, rotated, markedDue, failed, skipped}
   */
  async rotateAll(ctx) {
    if( !ctx ) ctx = await createContext({requestor: 'pgfarm:password-rotation-cron'});
    let states = config.pgInstance.states;

    let instances = [];
    let offset = 0, limit = 100;
    while( true ) {
      let page = await client.getInstances({limit, offset});
      instances.push(...page);
      if( page.length < limit ) break;
      offset += limit;
    }

    let summary = {total: instances.length, rotated: 0, markedDue: 0, failed: 0, skipped: 0};
    let queue = [];

    for( let instance of instances ) {
      if( instance.state === states.RUN ) {
        queue.push(instance);
      } else if( instance.state === states.SLEEP ) {
        await client.updatePasswordRotation(instance.instance_id, {due: true});
        summary.markedDue++;
      } else {
        summary.skipped++;
      }
    }

    logger.info(`Rotating passwords for ${queue.length} running instances, ${summary.markedDue} sleeping instances marked due`, ctx.logSignal);

    let worker = async () => {
      while( queue.length ) {
        let instance = queue.shift();
        let iCtx;
        try {
          iCtx = await this._createContext({
            instance : instance.instance_id,
            organization : instance.organization_id,
            requestor : 'pgfarm:password-rotation-cron'
          });
          await this.rotate(iCtx);
          summary.rotated++;
        } catch(e) {
          summary.failed++;
          logger.error('Password rotation failed for instance', {instance: instance.name, error: e.message}, iCtx?.logSignal);
        }
      }
    };

    let workers = [];
    for( let i = 0; i < Math.max(1, config.passwordRotation.concurrency); i++ ) {
      workers.push(worker());
    }
    await Promise.all(workers);

    logger.info('Password rotation complete', summary, ctx.logSignal);
    return summary;
  }

  /**
   * @method _createContext
   * @description create a context for an instance.  Wrapped for testing.
   *
   * @param {Object} opts createContext() options
   *
   * @returns {Promise<Object>}
   */
  _createContext(opts) {
    return createContext(opts);
  }

  /**
   * @method report
   * @description password rotation status for all instances
   *
   * @returns {Promise<Array<Object>>}
   */
  async report() {
    let rows = await client.getPasswordRotationReport();
    return rows.map(r => ({
      organization : r.organization_name,
      instance : r.instance_name,
      state : r.state,
      due : r.due === true,
      rotatedAt : r.rotated_at,
      lastAttemptAt : r.last_attempt_at,
      lastError : r.last_error
    }));
  }

}

const instance = new PasswordRotation();
export default instance;
