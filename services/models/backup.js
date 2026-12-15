import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import client from '../lib/pg-admin-client.js';
import pgInstClient from '../lib/pg-instance-client.js';
import kubectl from '../lib/kubectl.js';
import logger from '../lib/logger.js';
import config from '../lib/config.js';
import utils from '../lib/utils.js';
import modelUtils from './utils.js';
import { getContext, createContext } from '../lib/context.js';

const GB = 1024 * 1024 * 1024;
const PERIOD_REGEX = /^\d{4}-\d{2}$/;
const GCS_PATH_REGEX = /^gs:\/\/([a-z0-9][a-z0-9._-]{1,220}[a-z0-9])(\/[^\s]*)?$/;
const ARCHIVE_PERIOD = 'archive';
const JOB_SCRIPT = '/services/backup-job/index.js';
const RESULT_MARKER = 'PGFARM_BACKUP_RESULT';
const RESTORE_WARNING_MARKER = 'PGFARM_RESTORE_WARNING';

/**
 * @class BackupError
 * @description Error with an http status code for the api layer
 */
class BackupError extends Error {
  /**
   * @param {String} message error message
   * @param {Number} status http status code
   */
  constructor(message, status=400) {
    super(message);
    this.status = status;
  }
}

/**
 * @class BackupModel
 * @description Backups and restores of pg farm instances.  Each backup or restore runs as
 * a throw away k8s job with an ephemeral disk sized to the instance.  The backup job dumps
 * roles and all databases (pg_dump -Fc) using the instance's own postgres image, then
 * uploads the dump files to GCS.  The restore job reverses the process.
 *
 * Backups are stored at <root>/<org>/<instance>/<YYYY-MM>/ where root is the pgfarm default
 * bucket or a user supplied gs:// path.  Backups in the same month overwrite each other.
 */
class BackupModel {

  constructor() {
    // instance_id -> {type, backupId, promise} for in process backup/restore runs
    this.running = {};
    this.BackupError = BackupError;
  }

  /**
   * @method getPeriod
   * @description get the backup period (YYYY-MM) for a date, in the cron timezone
   *
   * @param {Date} date defaults to now
   *
   * @returns {String} YYYY-MM
   */
  getPeriod(date=new Date()) {
    let parts = new Intl.DateTimeFormat('en-CA', {
      timeZone : 'America/Los_Angeles',
      year : 'numeric',
      month : '2-digit'
    }).formatToParts(date);
    let year = parts.find(p => p.type === 'year').value;
    let month = parts.find(p => p.type === 'month').value;
    return `${year}-${month}`;
  }

  /**
   * @method parseGcsPath
   * @description validate and parse a user supplied gs:// path
   *
   * @param {String} gcsPath gs://bucket or gs://bucket/path
   *
   * @returns {Object} {url, bucket, path}.  url has no trailing slash
   */
  parseGcsPath(gcsPath='') {
    gcsPath = String(gcsPath || '').trim().replace(/\/+$/, '');
    let match = gcsPath.match(GCS_PATH_REGEX);
    if( !match ) {
      throw new BackupError('Invalid backup location. Must be in the form gs://bucket-name or gs://bucket-name/path');
    }
    let bucketPath = (match[2] || '').replace(/^\/+/, '');
    if( bucketPath.split('/').some(p => p === '.' || p === '..') ) {
      throw new BackupError('Invalid backup location path: '+gcsPath);
    }
    return {
      url : gcsPath,
      bucket : match[1],
      path : bucketPath
    };
  }

  /**
   * @method getInstanceRoot
   * @description get the gs:// folder that holds all backup periods for an instance
   *
   * @param {Object} ctx context with instance and organization
   * @param {Object} opts
   * @param {String} opts.gcsPath custom gs:// path.  If not provided the default bucket is used
   *
   * @returns {String} gs:// url, no trailing slash
   */
  getInstanceRoot(ctx, opts={}) {
    let base = opts.gcsPath ? this.parseGcsPath(opts.gcsPath).url : `gs://${config.backup.bucket}`;
    let org = ctx?.organization?.name || '_';
    return `${base}/${org}/${ctx.instance.name}`;
  }

  /**
   * @method getLocation
   * @description get the gs:// backup period folder for an instance
   *
   * @param {Object} ctx context with instance and organization
   * @param {Object} opts
   * @param {String} opts.period YYYY-MM.  Defaults to the current period
   * @param {String} opts.gcsPath custom gs:// path
   *
   * @returns {String} gs:// url, no trailing slash
   */
  getLocation(ctx, opts={}) {
    let period = opts.period || this.getPeriod();
    if( period !== ARCHIVE_PERIOD && !PERIOD_REGEX.test(period) ) {
      throw new BackupError('Invalid backup period, must be YYYY-MM: '+period);
    }
    return `${this.getInstanceRoot(ctx, opts)}/${period}`;
  }

  /**
   * @method getDiskSize
   * @description get the throw away disk size for a given number of bytes
   *
   * @param {Number} bytes database or dump size in bytes
   *
   * @returns {String} k8s storage quantity, ex: 15Gi
   */
  getDiskSize(bytes=0) {
    // round to 3 decimals first so float error (ex: 200 * 1.1) does not add a GB
    let scaled = Math.round((Number(bytes) / GB) * config.backup.diskSizeFactor * 1000) / 1000;
    let gb = Math.ceil(scaled) + config.backup.diskHeadroomGb;
    return Math.max(config.backup.diskMinGb, gb)+'Gi';
  }

  /**
   * @method getDbSize
   * @description query the instance for all non-template databases and their sizes.
   * Instance must be in the RUN state.
   *
   * @param {Object} ctx context with instance
   *
   * @returns {Promise<Object>} {total, databases: [{name, size}]}
   */
  async getDbSize(ctx) {
    let con = await this.models.instance.getConnection(ctx);
    let resp = await pgInstClient.query(con, `
      SELECT datname AS name, pg_database_size(datname)::bigint AS size
      FROM pg_database
      WHERE NOT datistemplate AND datallowconn
      ORDER BY datname
    `);
    let databases = resp.rows.map(r => ({name: r.name, size: Number(r.size)}));
    return {
      total : databases.reduce((total, db) => total + db.size, 0),
      databases
    };
  }

  /**
   * @method isRunning
   * @description check if a backup or restore is running for an instance
   *
   * @param {String} instanceId instance id
   *
   * @returns {Promise<Boolean>}
   */
  async isRunning(instanceId) {
    if( this.running[instanceId] ) return true;
    let running = await client.getRunningBackups({instanceId});
    return running.length > 0;
  }

  /**
   * @method getConfig
   * @description get the backup config for an instance
   *
   * @param {Object} ctx context with instance
   *
   * @returns {Promise<Object>} {gcsPath, isCustom, root, updatedBy, updatedAt}
   */
  async getConfig(ctx) {
    ctx = getContext(ctx);
    let row = await client.getBackupConfig(ctx.instance.instance_id);
    return {
      gcsPath : row.gcs_path || null,
      isCustom : !!row.gcs_path,
      root : this.getInstanceRoot(ctx, {gcsPath: row.gcs_path}),
      updatedBy : row.updated_by,
      updatedAt : row.updated_at
    };
  }

  /**
   * @method setConfig
   * @description set (or clear) the custom backup location for an instance.  A custom
   * location is validated (same region, backup service account read/write access) before
   * it is saved.
   *
   * @param {Object} ctx context with instance
   * @param {String|null} gcsPath gs:// path or null to use the pgfarm default bucket
   *
   * @returns {Promise<Object>} new config, see getConfig()
   */
  async setConfig(ctx, gcsPath) {
    ctx = getContext(ctx);

    if( gcsPath ) {
      let parsed = this._parseCustomPath(gcsPath);
      await this.validateLocation(parsed.url);
      gcsPath = parsed.url;
    } else {
      gcsPath = null;
    }

    await client.setBackupConfig(ctx.instance.instance_id, {
      gcsPath,
      updatedBy : ctx.requestor
    });

    logger.info('Backup location updated', {gcsPath: gcsPath || 'default'}, ctx.logSignal);
    return this.getConfig(ctx);
  }

  /**
   * @method testLocation
   * @description test that the backup service account can use a custom gs:// location,
   * without saving it.  Defaults to the instance's saved custom location.
   *
   * @param {Object} ctx context with instance
   * @param {String} gcsPath optional gs:// path.  Defaults to the saved custom location
   *
   * @returns {Promise<Object>} {ok, gcsPath, bucket, location, checks}
   */
  async testLocation(ctx, gcsPath) {
    ctx = getContext(ctx);

    if( !gcsPath ) {
      let backupConfig = await this.getConfig(ctx);
      if( !backupConfig.isCustom ) {
        throw new BackupError('No custom backup location is set for this instance.  Provide a gs:// path to test.');
      }
      gcsPath = backupConfig.gcsPath;
    }

    let parsed = this._parseCustomPath(gcsPath);
    let resp = await this.validateLocation(parsed.url);

    return {
      ok : true,
      gcsPath : parsed.url,
      bucket : resp.bucket,
      location : resp.location,
      checks : [
        `bucket gs://${resp.bucket} is readable`,
        `bucket is in the ${resp.location} region`,
        'write a test file',
        'read the test file',
        'delete the test file'
      ]
    };
  }

  /**
   * @method _parseCustomPath
   * @description parse a custom gs:// backup location, refusing the PG Farm backup bucket
   *
   * @param {String} gcsPath gs:// path
   *
   * @returns {Object} see parseGcsPath()
   */
  _parseCustomPath(gcsPath) {
    let parsed = this.parseGcsPath(gcsPath);
    if( parsed.bucket === config.backup.bucket ) {
      throw new BackupError('The PG Farm backup bucket can not be used as a custom backup location');
    }
    return parsed;
  }

  /**
   * @method redactDefaultLocation
   * @description remove the PG Farm backup bucket from a backup status or config response.
   * Used for users that are not PG Farm admins, they don't need to know where PG Farm
   * stores backups.  Custom locations are kept.
   *
   * @param {Object} resp getStatus(), getConfig() or _formatRecord() response.  Modified in place
   *
   * @returns {Object} resp
   */
  redactDefaultLocation(resp) {
    if( !resp ) return resp;

    let cfg = resp.config || (('isCustom' in resp) ? resp : null);
    if( cfg ) {
      delete cfg.defaultBucket;
      if( !cfg.isCustom ) cfg.root = null;
    }

    let records = ('backupId' in resp) ? [resp] :
      [resp.lastBackup, resp.lastAttempt, ...(resp.running || []), ...(resp.history || [])];
    for( let record of records ) {
      if( record && !record.customLocation ) record.location = null;
    }
    return resp;
  }

  /**
   * @method validateLocation
   * @description verify a custom gs:// location is in the backup region and the pgfarm
   * backup service account can read, write and delete objects.  gcloud commands
   * impersonate the backup service account so the check matches what the backup job can do.
   *
   * @param {String} gcsPath gs:// path
   *
   * @returns {Promise<Object>} {bucket, location}
   */
  async validateLocation(gcsPath) {
    let parsed = this.parseGcsPath(gcsPath);
    let sa = config.backup.serviceAccount;

    let resp = await this._gcloud(['buckets', 'describe', 'gs://'+parsed.bucket, '--format=json'], {impersonate: true});
    if( resp.code !== 0 ) {
      throw new BackupError(`Unable to read bucket gs://${parsed.bucket} as ${sa}. Make sure the bucket exists and `+
        `${sa} has the Storage Legacy Bucket Reader role on the bucket. ${this._gcloudError(resp)}`);
    }

    let bucketInfo = JSON.parse(resp.stdout || '{}');
    let location = String(bucketInfo.location || '').toUpperCase();
    if( location !== config.backup.region ) {
      throw new BackupError(`Bucket gs://${parsed.bucket} is in location ${location || 'unknown'}. `+
        `Backup buckets must be in the ${config.backup.region} region.`);
    }

    // read/write/delete check
    let checkUrl = `${parsed.url}/.pgfarm-access-check`;
    let tmpFile = path.join(os.tmpdir(), `pgfarm-access-check-${Date.now()}`);
    await fs.writeFile(tmpFile, `pgfarm backup access check ${new Date().toISOString()}\n`);

    try {
      resp = await this._gcloud(['cp', tmpFile, checkUrl], {impersonate: true});
      if( resp.code !== 0 ) {
        throw new BackupError(`Unable to write to ${parsed.url} as ${sa}. Make sure ${sa} has `+
          `the Storage Object Admin role on the bucket. ${this._gcloudError(resp)}`);
      }

      resp = await this._gcloud(['cat', checkUrl], {impersonate: true});
      if( resp.code !== 0 ) {
        throw new BackupError(`Unable to read from ${parsed.url} as ${sa}. ${this._gcloudError(resp)}`);
      }

      resp = await this._gcloud(['rm', checkUrl], {impersonate: true});
      if( resp.code !== 0 ) {
        throw new BackupError(`Unable to delete from ${parsed.url} as ${sa}. Make sure ${sa} has `+
          `the Storage Object Admin role on the bucket. ${this._gcloudError(resp)}`);
      }
    } finally {
      await fs.rm(tmpFile, {force: true});
    }

    return {bucket: parsed.bucket, location};
  }

  /**
   * @method canUserBackup
   * @description instance admins (non pgfarm admins) can run one on demand backup per
   * config.backup.userRateLimitHours.  Failed and skipped backups do not count.
   *
   * @param {Object} ctx context with instance
   *
   * @returns {Promise<Object>} {allowed, nextAllowedAt}
   */
  async canUserBackup(ctx) {
    ctx = getContext(ctx);
    let last = await client.getLastBackup(ctx.instance.instance_id, {
      trigger : ['USER'],
      status : ['RUNNING', 'COMPLETED']
    });
    if( !last ) return {allowed: true, nextAllowedAt: null};

    let nextAllowedAt = new Date(new Date(last.started_at).getTime() + config.backup.userRateLimitHours * 60 * 60 * 1000);
    return {
      allowed : nextAllowedAt.getTime() <= Date.now(),
      nextAllowedAt
    };
  }

  /**
   * @method getStatus
   * @description get the backup status for an instance: config, last successful backup,
   * last attempt, running job and recent history.
   *
   * @param {Object} ctx context with instance
   *
   * @returns {Promise<Object>}
   */
  async getStatus(ctx) {
    ctx = getContext(ctx);
    let instanceId = ctx.instance.instance_id;

    let [backupConfig, lastBackup, lastAttempt, history, userBackup, running] = await Promise.all([
      this.getConfig(ctx),
      client.getLastBackup(instanceId, {status: 'COMPLETED'}),
      client.getLastBackup(instanceId),
      client.getBackupHistory(instanceId, {limit: 10}),
      this.canUserBackup(ctx),
      client.getRunningBackups({instanceId})
    ]);

    return {
      config : {
        ...backupConfig,
        defaultBucket : `gs://${config.backup.bucket}`,
        serviceAccount : config.backup.serviceAccount,
        region : config.backup.region,
        maxSizeGb : config.backup.maxSizeGb,
        retentionMonths : config.backup.retentionMonths,
        userRateLimitHours : config.backup.userRateLimitHours,
        schedule : config.backup.cron
      },
      lastBackup : this._formatRecord(lastBackup),
      lastAttempt : this._formatRecord(lastAttempt),
      running : running.map(r => this._formatRecord(r)),
      userBackup,
      history : history.map(r => this._formatRecord(r))
    };
  }

  /**
   * @method getLastBackupSummary
   * @description small summary of the last successful backup for an instance, used in
   * instance/database api responses.
   *
   * @param {String} instanceId instance id
   *
   * @returns {Promise<Object|null>} {completedAt, period, customLocation}
   */
  async getLastBackupSummary(instanceId) {
    let last = await client.getLastBackup(instanceId, {status: 'COMPLETED'});
    if( !last ) return null;
    return {
      completedAt : last.completed_at,
      period : last.period,
      customLocation : last.custom_location
    };
  }

  /**
   * @method backup
   * @description start a backup of an instance.  The backup record is created and the
   * pre-checks are run synchronously so api callers get immediate feedback.  The backup
   * job itself runs async unless opts.wait is true.
   *
   * Sleeping instances are woken, backed up and put back to sleep.  Instances larger than
   * config.backup.maxSizeGb are skipped unless they have a custom location (or the backup
   * was requested by a pgfarm admin).
   *
   * @param {Object} ctx context with instance and organization
   * @param {Object} opts
   * @param {String} opts.trigger CRON, USER or ADMIN.  Default ADMIN
   * @param {Boolean} opts.wait wait for the backup to complete.  Default false
   *
   * @returns {Promise<Object>} {record, promise}.  promise resolves to the final record
   */
  async backup(ctx, opts={}) {
    ctx = getContext(ctx);
    let trigger = opts.trigger || 'ADMIN';
    let instance = await client.getInstance(ctx);
    let instanceId = instance.instance_id;

    if( await this.isRunning(instanceId) ) {
      throw new BackupError('A backup or restore is already running for instance '+instance.name, 409);
    }

    if( trigger === 'USER' ) {
      let check = await this.canUserBackup(ctx);
      if( !check.allowed ) {
        throw new BackupError(`On demand backups are limited to one every ${config.backup.userRateLimitHours} hours. `+
          `Next backup allowed after ${check.nextAllowedAt.toISOString()}. Please contact the PG Farm administrators if you need an additional backup.`, 429);
      }
    }

    let states = config.pgInstance.states;
    if( ![states.RUN, states.SLEEP].includes(instance.state) ) {
      throw new BackupError(`Instance ${instance.name} is in the ${instance.state} state. Backups require the RUN or SLEEP state.`, 409);
    }

    let backupConfig = await this.getConfig(ctx);
    let period = this.getPeriod();
    let record = await client.createBackupRecord({
      instanceId,
      type : 'BACKUP',
      trigger,
      requestedBy : ctx.requestor || (trigger === 'CRON' ? 'pgfarm:backup-cron' : null),
      period,
      location : this.getLocation(ctx, {period, gcsPath: backupConfig.gcsPath}),
      customLocation : backupConfig.isCustom
    });

    // skip large instances without waking them, based on the last known size
    let enforceSize = trigger !== 'ADMIN' && !backupConfig.isCustom;
    if( enforceSize ) {
      let lastKnown = await client.getLastBackup(instanceId, {status: ['COMPLETED', 'SKIPPED']});
      let lastSize = Number(lastKnown?.db_size_bytes || 0);
      if( lastSize > config.backup.maxSizeGb * GB ) {
        let message = this._tooLargeMessage(lastSize);
        record = await client.updateBackupRecord(record.instance_backup_id, {
          status : 'SKIPPED',
          db_size_bytes : lastSize,
          completed_at : new Date(),
          message : message+' (last known size)'
        });
        if( trigger === 'USER' ) throw new BackupError(message, 400);
        return {record, promise: Promise.resolve(record)};
      }
    }

    let promise = this._track(instanceId, 'BACKUP', record, () => this._runBackup(ctx, record, {
      instance,
      backupConfig,
      enforceSize
    }));

    if( opts.wait ) await promise;
    return {record, promise};
  }

  /**
   * @method _runBackup
   * @description run the backup: wake instance if asleep, size check, run the backup job,
   * update the record, put the instance back to sleep.
   *
   * @param {Object} ctx context with instance and organization
   * @param {Object} record backup record
   * @param {Object} opts
   * @param {Object} opts.instance current instance row
   * @param {Object} opts.backupConfig see getConfig()
   * @param {Boolean} opts.enforceSize skip if larger than config.backup.maxSizeGb
   * @param {Boolean} opts.skipWake do not wake/sleep the instance (archive)
   * @param {Object} opts.dbInfo precomputed getDbSize() result
   * @param {Number} opts.retention period folders to keep, overrides default retention logic
   *
   * @returns {Promise<Object>} final backup record
   */
  async _runBackup(ctx, record, opts={}) {
    let backupId = record.instance_backup_id;
    let startedAt = new Date();
    let wasAsleep = false;
    let states = config.pgInstance.states;

    try {
      if( !opts.skipWake && opts.instance.state === states.SLEEP ) {
        wasAsleep = true;
        logger.info('Waking sleeping instance for backup', ctx.logSignal);
        let startResp = await this.models.admin.startInstance(ctx, {pgRest: false});
        if( startResp.starting ) await startResp.instance;
        ctx.instance = await client.getInstance(ctx);
      }

      let dbInfo = opts.dbInfo || await this.getDbSize(ctx);
      await client.updateBackupRecord(backupId, {db_size_bytes: dbInfo.total});

      if( opts.enforceSize && dbInfo.total > config.backup.maxSizeGb * GB ) {
        let message = this._tooLargeMessage(dbInfo.total);
        logger.info('Skipping backup, instance too large', {size: dbInfo.total}, ctx.logSignal);
        return await client.updateBackupRecord(backupId, {
          status : 'SKIPPED',
          completed_at : new Date(),
          message
        });
      }

      let retention = opts.retention;
      if( retention === undefined ) {
        retention = opts.backupConfig.isCustom ? null : config.backup.retentionMonths;
      }

      let result = await this.runJob(ctx, {
        type : 'BACKUP',
        backupId,
        location : record.location,
        databases : dbInfo.databases.map(db => db.name),
        diskSize : this.getDiskSize(dbInfo.total),
        retention,
        meta : {
          instance : ctx.instance.name,
          organization : ctx.organization?.name || null,
          period : record.period,
          trigger : record.trigger,
          requestedBy : record.requested_by,
          startedAt : startedAt.toISOString(),
          dbSizeBytes : dbInfo.total
        }
      });

      logger.info('Backup complete', {location: record.location}, ctx.logSignal);
      return await client.updateBackupRecord(backupId, {
        status : 'COMPLETED',
        job_name : result.jobName,
        dump_size_bytes : result.result?.dumpSizeBytes || null,
        completed_at : new Date(),
        message : null
      });
    } catch(e) {
      logger.error('Backup failed', {error: e.message}, ctx.logSignal);
      await client.updateBackupRecord(backupId, {
        status : 'FAILED',
        completed_at : new Date(),
        message : (e.message || String(e)).slice(0, 4000)
      });
      throw e;
    } finally {
      if( wasAsleep ) {
        await this._returnToSleep(ctx, startedAt);
      }
    }
  }

  /**
   * @method _returnToSleep
   * @description put an instance that was woken for a backup back to sleep, unless
   * someone connected to it while the backup was running.
   *
   * @param {Object} ctx context with instance
   * @param {Date} startedAt when the backup started
   *
   * @returns {Promise<void>}
   */
  async _returnToSleep(ctx, startedAt) {
    try {
      let lastEvent = await client.getLastDatabaseEvent(ctx.instance.instance_id);
      if( lastEvent && new Date(lastEvent.timestamp) > startedAt ) {
        logger.info('Instance was used during backup, leaving awake', ctx.logSignal);
        return;
      }
      logger.info('Returning instance to sleep after backup', ctx.logSignal);
      ctx.instance = await client.getInstance(ctx);
      await this.models.admin.stopInstance(ctx);
    } catch(e) {
      logger.error('Failed to return instance to sleep after backup', {error: e.message}, ctx.logSignal);
    }
  }

  /**
   * @method restore
   * @description restore an instance from a backup.  The instance is started in the
   * RESTORING state, a restore job downloads the backup and runs pg_restore, then the
   * instance is returned to the RUN state and the public user is reconciled.
   *
   * @param {Object} ctx context with instance and organization
   * @param {Object} opts
   * @param {String} opts.period YYYY-MM (or 'archive') backup period in the current backup location
   * @param {String} opts.location full gs:// backup period folder, overrides period
   * @param {String} opts.diskSize k8s storage quantity for the work disk, ex: 50Gi
   * @param {Boolean} opts.wait wait for the restore to complete. Default false
   *
   * @returns {Promise<Object>} {record, promise}
   */
  async restore(ctx, opts={}) {
    ctx = getContext(ctx);
    let instance = await client.getInstance(ctx);
    let instanceId = instance.instance_id;
    let states = config.pgInstance.states;

    if( await this.isRunning(instanceId) ) {
      throw new BackupError('A backup or restore is already running for instance '+instance.name, 409);
    }
    if( [states.CREATING, states.STOPPING, states.ARCHIVING].includes(instance.state) ) {
      throw new BackupError(`Instance ${instance.name} is in the ${instance.state} state and can not be restored`, 409);
    }

    // find the backup to restore
    let location, period, source;
    let backupConfig = await this.getConfig(ctx);
    if( opts.location ) {
      location = this.parseGcsPath(opts.location).url;
      period = location.split('/').pop();
    } else if( opts.period ) {
      period = opts.period;
      location = this.getLocation(ctx, {period, gcsPath: backupConfig.gcsPath});
    } else {
      source = await client.getLastBackup(instanceId, {status: 'COMPLETED'});
      if( !source ) {
        throw new BackupError('No completed backup found for instance '+instance.name+'. Specify a period or location.', 404);
      }
      location = source.location;
      period = source.period;
    }

    if( !source ) {
      let history = await client.getBackupHistory(instanceId, {limit: 100});
      source = history.find(r => r.type === 'BACKUP' && r.status === 'COMPLETED' && r.location === location);
    }

    let diskSize = opts.diskSize;
    if( !diskSize ) {
      // dump files are compressed, the work disk only needs to hold the dump
      diskSize = this.getDiskSize(source?.dump_size_bytes || source?.db_size_bytes || 0);
    }

    let record = await client.createBackupRecord({
      instanceId,
      type : 'RESTORE',
      trigger : 'ADMIN',
      requestedBy : ctx.requestor,
      period,
      location,
      customLocation : !location.startsWith(`gs://${config.backup.bucket}/`)
    });

    let promise = this._track(instanceId, 'RESTORE', record, () => this._runRestore(ctx, record, {diskSize}));
    if( opts.wait ) await promise;
    return {record, promise};
  }

  /**
   * @method _runRestore
   * @description run the restore job and bring the instance back to RUN
   *
   * @param {Object} ctx context with instance and organization
   * @param {Object} record restore record
   * @param {Object} opts
   * @param {String} opts.diskSize k8s storage quantity for the work disk
   *
   * @returns {Promise<Object>} final restore record
   */
  async _runRestore(ctx, record, opts={}) {
    let backupId = record.instance_backup_id;

    try {
      // start the instance in the restoring state
      await this.models.instance.start(ctx, {isRestoring: true});
      await utils.waitUntil(ctx.instance.hostname, ctx.instance.port);
      ctx.instance = await client.getInstance(ctx);

      // pg_restore --clean --create drops each database, which fails while PostgREST
      // holds connections.  admin.startInstance() restarts PostgREST after the restore.
      await this._stopPgRest(ctx);

      let result = await this.runJob(ctx, {
        type : 'RESTORE',
        backupId,
        location : record.location,
        diskSize : opts.diskSize
      });

      // roles.sql restores the role passwords from when the backup was taken.  Re-apply the
      // current passwords from the admin database before PostgREST starts.
      let syncWarning = null;
      try {
        await this.models.instance.syncUsers(ctx, {restartPgRest: false});
      } catch(e) {
        logger.error('Unable to re-apply user passwords after restore', {error: e.message}, ctx.logSignal);
        syncWarning = 'Unable to re-apply user passwords after the restore, run pgfarm instance sync-users. '+e.message;
      }

      // return instance to the RUN state and start pgRest
      let startResp = await this.models.admin.startInstance(ctx);
      if( startResp.starting ) {
        await startResp.instance;
        await startResp.pgrest;
      }
      ctx.instance = await client.getInstance(ctx);

      // the roles dump may contain a public role from before the public user was disabled,
      // or be missing it if it was enabled after the backup.  Match the admin database.
      try {
        let action = await this.models.publicUser.reconcile(ctx);
        logger.info('Public user reconcile after restore: '+action, ctx.logSignal);
      } catch(e) {
        logger.error('Error reconciling public user after restore', {error: e.message}, ctx.logSignal);
      }

      let messages = [];
      if( result.warnings.length ) {
        messages.push('pg_restore reported errors for: '+result.warnings.join(', ')+'. Check the instance data.');
      }
      if( syncWarning ) messages.push(syncWarning);
      let message = messages.length ? messages.join(' ') : null;

      return await client.updateBackupRecord(backupId, {
        status : 'COMPLETED',
        job_name : result.jobName,
        completed_at : new Date(),
        message
      });
    } catch(e) {
      logger.error('Restore failed', {error: e.message}, ctx.logSignal);
      await client.updateBackupRecord(backupId, {
        status : 'FAILED',
        completed_at : new Date(),
        message : (e.message || String(e)).slice(0, 4000)
      });
      throw e;
    }
  }

  /**
   * @method _stopPgRest
   * @description stop PostgREST for every database in the instance
   *
   * @param {Object} ctx context with instance and organization
   *
   * @returns {Promise<void>}
   */
  async _stopPgRest(ctx) {
    let dbs = await client.getInstanceDatabases(ctx);
    for( let db of dbs ) {
      let dbCtx = ctx.clone();
      await dbCtx.update({database: db.name});
      await this.models.pgRest.stop(dbCtx);
    }
  }

  /**
   * @method archive
   * @description backup an instance to <root>/<org>/<instance>/archive (never pruned)
   * then stop the instance in the ARCHIVE state.
   *
   * @param {Object} ctx context with instance and organization
   * @param {Object} opts
   * @param {Boolean} opts.wait wait for the archive to complete. Default false
   *
   * @returns {Promise<Object>} {record, promise}
   */
  async archive(ctx, opts={}) {
    ctx = getContext(ctx);
    let instance = await client.getInstance(ctx);
    let instanceId = instance.instance_id;
    let states = config.pgInstance.states;

    if( await this.isRunning(instanceId) ) {
      throw new BackupError('A backup or restore is already running for instance '+instance.name, 409);
    }
    if( ![states.RUN, states.SLEEP].includes(instance.state) ) {
      throw new BackupError(`Instance ${instance.name} must be in the RUN or SLEEP state to archive`, 409);
    }

    let backupConfig = await this.getConfig(ctx);
    let record = await client.createBackupRecord({
      instanceId,
      type : 'BACKUP',
      trigger : 'ADMIN',
      requestedBy : ctx.requestor,
      period : ARCHIVE_PERIOD,
      location : this.getLocation(ctx, {period: ARCHIVE_PERIOD, gcsPath: backupConfig.gcsPath}),
      customLocation : backupConfig.isCustom,
      message : 'archive'
    });

    let promise = this._track(instanceId, 'BACKUP', record, async () => {
      if( instance.state === states.SLEEP ) {
        let startResp = await this.models.admin.startInstance(ctx, {pgRest: false});
        if( startResp.starting ) await startResp.instance;
      }
      ctx.instance = await client.getInstance(ctx);
      let dbInfo = await this.getDbSize(ctx);

      await this.models.instance.setInstanceState(ctx, states.ARCHIVING);
      ctx.instance = await client.getInstance(ctx);

      // stop pgRest so no writes happen during the archive
      await this._stopPgRest(ctx);

      let final;
      try {
        final = await this._runBackup(ctx, record, {
          instance : ctx.instance,
          backupConfig,
          enforceSize : false,
          skipWake : true,
          dbInfo,
          retention : null
        });
      } catch(e) {
        logger.error('Archive backup failed, returning instance to RUN', ctx.logSignal);
        await this.models.instance.setInstanceState(ctx, states.RUN);
        throw e;
      }

      await this.models.instance.stop(ctx, {isArchived: true});
      return final;
    });

    if( opts.wait ) await promise;
    return {record, promise};
  }

  /**
   * @method backupAll
   * @description monthly backup of all instances in the RUN or SLEEP state.  Runs
   * config.backup.concurrency backups at a time.
   *
   * @param {Object} ctx optional base context
   *
   * @returns {Promise<Object>} {total, completed, skipped, failed}
   */
  async backupAll(ctx) {
    if( !ctx ) ctx = await createContext({requestor: 'pgfarm:backup-cron'});
    let states = config.pgInstance.states;

    let instances = [];
    let offset = 0, limit = 100;
    while( true ) {
      let page = await client.getInstances({limit, offset});
      instances.push(...page);
      if( page.length < limit ) break;
      offset += limit;
    }
    instances = instances.filter(i => [states.RUN, states.SLEEP].includes(i.state));

    logger.info(`Starting monthly backup of ${instances.length} instances`, ctx.logSignal);
    let summary = {total: instances.length, completed: 0, skipped: 0, failed: 0};

    let queue = [...instances];
    let worker = async () => {
      while( queue.length ) {
        let instance = queue.shift();
        let iCtx = await createContext({
          instance : instance.instance_id,
          organization : instance.organization_id,
          requestor : 'pgfarm:backup-cron'
        });

        try {
          let {promise} = await this.backup(iCtx, {trigger: 'CRON'});
          let final = await promise;
          if( final?.status === 'SKIPPED' ) summary.skipped++;
          else summary.completed++;
        } catch(e) {
          summary.failed++;
          logger.error('Monthly backup failed for instance', {error: e.message}, iCtx.logSignal);
        }
      }
    };

    let workers = [];
    for( let i = 0; i < Math.max(1, config.backup.concurrency); i++ ) {
      workers.push(worker());
    }
    await Promise.all(workers);

    logger.info('Monthly backup complete', summary, ctx.logSignal);
    return summary;
  }

  /**
   * @method reconcileRunning
   * @description called on admin service start.  Backup/restore records left in the
   * RUNNING state by a prior admin service process are resolved: if the job still exists
   * it is watched to completion, otherwise the record is marked FAILED.
   *
   * @returns {Promise<void>}
   */
  async reconcileRunning() {
    let running = await client.getRunningBackups();
    for( let record of running ) {
      if( this.running[record.instance_id] ) continue;

      let jobName = this.getJobName(record.type, record.instance_backup_id);
      let job = null;
      try {
        job = await kubectl.get('job', jobName);
      } catch(e) {}

      if( !job ) {
        logger.warn('Marking orphaned backup record as failed', {backupId: record.instance_backup_id});
        await client.updateBackupRecord(record.instance_backup_id, {
          status : 'FAILED',
          completed_at : new Date(),
          message : 'Backup interrupted, admin service restarted'
        });
        await this._deleteJob(jobName);
        continue;
      }

      logger.info('Resuming watch of backup job', {jobName});
      this._track(record.instance_id, record.type, record, async () => {
        try {
          let result = await this._watchJob(jobName, record.type);
          return await client.updateBackupRecord(record.instance_backup_id, {
            status : 'COMPLETED',
            job_name : jobName,
            dump_size_bytes : result.result?.dumpSizeBytes || null,
            completed_at : new Date(),
            message : record.type === 'RESTORE' ?
              'Restore job completed after an admin service restart. Instance may need to be restarted.' : null
          });
        } catch(e) {
          await client.updateBackupRecord(record.instance_backup_id, {
            status : 'FAILED',
            completed_at : new Date(),
            message : (e.message || String(e)).slice(0, 4000)
          });
          throw e;
        }
      }).catch(e => logger.error('Resumed backup job failed', {jobName, error: e.message}));
    }
  }

  /**
   * @method getJobName
   * @description k8s job (and secret) name for a backup/restore run
   *
   * @param {String} type BACKUP or RESTORE
   * @param {String} backupId backup id
   *
   * @returns {String}
   */
  getJobName(type, backupId) {
    return `${type.toLowerCase()}-${backupId}`;
  }

  /**
   * @method buildJob
   * @description build the k8s job and secret for a backup or restore
   *
   * @param {Object} ctx context with instance
   * @param {Object} opts
   * @param {String} opts.type BACKUP or RESTORE
   * @param {String} opts.backupId backup id
   * @param {String} opts.location gs:// backup period folder
   * @param {Array<String>} opts.databases databases to dump (BACKUP)
   * @param {String} opts.diskSize k8s storage quantity
   * @param {Number} opts.retention period folders to keep (BACKUP)
   * @param {Object} opts.meta backup.json metadata (BACKUP)
   *
   * @returns {Promise<Object>} {job, secret, jobName}
   */
  async buildJob(ctx, opts={}) {
    let jobName = this.getJobName(opts.type, opts.backupId);
    let hostname = ctx.instance.hostname;
    let customProps = await client.getInstanceConfig(ctx);
    let pgImage = customProps.image || config.pgInstance.image;
    let con = await this.models.instance.getConnection(ctx);

    let templates = await modelUtils.getTemplate('backup-job');
    let job = templates.find(t => t.kind === 'Job');

    let labels = {
      'pgfarm-type' : 'backup-job',
      'pgfarm-instance' : hostname,
      'pgfarm-backup-type' : opts.type.toLowerCase()
    };

    job.metadata.name = jobName;
    job.metadata.labels = Object.assign({}, job.metadata.labels, labels);
    job.spec.activeDeadlineSeconds = config.backup.jobTimeoutHours * 60 * 60;

    let podSpec = job.spec.template.spec;
    job.spec.template.metadata.labels = Object.assign({}, job.spec.template.metadata.labels, labels);

    // throw away disk
    let claimSpec = podSpec.volumes.find(v => v.name === 'work').ephemeral.volumeClaimTemplate.spec;
    claimSpec.resources.requests.storage = opts.diskSize;
    if( config.backup.storageClass ) {
      claimSpec.storageClassName = config.backup.storageClass;
    }

    let pgEnv = [
      {name: 'PGHOST', value: con.host},
      {name: 'PGPORT', value: String(con.port)},
      {name: 'PGUSER', value: con.user},
      {name: 'PGPASSWORD', valueFrom: {secretKeyRef: {name: jobName, key: 'password'}}}
    ];

    let pgStep, gcsStep;
    if( opts.type === 'BACKUP' ) {
      pgStep = podSpec.initContainers[0];
      gcsStep = podSpec.containers[0];

      pgStep.name = 'dump';
      pgStep.image = pgImage;
      pgStep.args = [this._dumpScript()];
      pgStep.env = [...pgEnv, {name: 'DATABASES', value: opts.databases.join('\n')}];

      gcsStep.name = 'upload';
      gcsStep.image = config.pgHelper.image;
      gcsStep.command = ['node'];
      gcsStep.args = [JOB_SCRIPT, 'upload', '--dir', '/work', '--location', opts.location, '--backup-id', opts.backupId];
      if( opts.retention ) {
        gcsStep.args.push('--retention', String(opts.retention));
      }
      gcsStep.env = [{name: 'BACKUP_META', value: JSON.stringify(opts.meta || {})}];
    } else {
      gcsStep = podSpec.initContainers[0];
      pgStep = podSpec.containers[0];

      gcsStep.name = 'download';
      gcsStep.image = config.pgHelper.image;
      gcsStep.command = ['node'];
      gcsStep.args = [JOB_SCRIPT, 'download', '--dir', '/work', '--location', opts.location];
      gcsStep.env = [];

      pgStep.name = 'restore';
      pgStep.image = pgImage;
      pgStep.args = [this._restoreScript()];
      pgStep.env = pgEnv;
    }

    // outside of GKE workload identity is not available, use the service account key secret
    if( config.k8s.platform !== 'gke' ) {
      gcsStep.env.push({name: 'GOOGLE_APPLICATION_CREDENTIALS', value: '/etc/google/service-account.json'});
      gcsStep.volumeMounts.push({name: 'service-account', mountPath: '/etc/google'});
      podSpec.volumes.push({name: 'service-account', secret: {secretName: 'service-account'}});
    }

    if( config.k8s.platform === 'docker-desktop' ) {
      for( let container of [...podSpec.initContainers, ...podSpec.containers] ) {
        if( container.image === config.pgHelper.image ) container.imagePullPolicy = 'Never';
        delete container.resources;
      }
    }

    let secret = {
      apiVersion : 'v1',
      kind : 'Secret',
      metadata : {name: jobName, labels},
      type : 'Opaque',
      stringData : {password: con.password}
    };

    return {job, secret, jobName};
  }

  /**
   * @method runJob
   * @description create the job (and password secret), wait for it to complete, collect
   * the results from the job logs then delete the job, its pod, ephemeral disk and secret.
   *
   * @param {Object} ctx context with instance
   * @param {Object} opts see buildJob()
   *
   * @returns {Promise<Object>} {jobName, result, warnings}
   */
  async runJob(ctx, opts={}) {
    let {job, secret, jobName} = await this.buildJob(ctx, opts);

    try {
      logger.info(`Creating ${opts.type.toLowerCase()} job ${jobName}`, {diskSize: opts.diskSize, location: opts.location}, ctx.logSignal);
      await kubectl.apply(secret, {stdin: true, isJson: true});
      let jobResp = await kubectl.apply(job, {stdin: true, isJson: true});

      // tie the secret to the job so k8s garbage collects it with the job
      secret.metadata.ownerReferences = [{
        apiVersion : 'batch/v1',
        kind : 'Job',
        name : jobName,
        uid : jobResp.metadata.uid
      }];
      await kubectl.apply(secret, {stdin: true, isJson: true});

      await client.updateBackupRecord(opts.backupId, {job_name: jobName});

      let result = await this._watchJob(jobName, opts.type);
      return {jobName, ...result};
    } finally {
      await this._deleteJob(jobName);
    }
  }

  /**
   * @method _watchJob
   * @description wait for a job to complete and parse its logs
   *
   * @param {String} jobName job name
   * @param {String} type BACKUP or RESTORE
   *
   * @returns {Promise<Object>} {result, warnings}
   */
  async _watchJob(jobName, type) {
    let status = await this.waitForJob(jobName);
    let gcsContainer = type === 'BACKUP' ? 'upload' : 'download';
    let pgContainer = type === 'BACKUP' ? 'dump' : 'restore';

    if( status !== 'succeeded' ) {
      let logs = await this.getJobLogs(jobName, pgContainer) + '\n' + await this.getJobLogs(jobName, gcsContainer);
      let tail = logs.split('\n').filter(l => l.trim()).slice(-20).join('\n');
      throw new Error(`${type.toLowerCase()} job ${jobName} ${status}. ${tail}`);
    }

    let result = null, warnings = [];
    if( type === 'BACKUP' ) {
      let logs = await this.getJobLogs(jobName, gcsContainer);
      for( let line of logs.split('\n') ) {
        if( !line.includes(RESULT_MARKER) ) continue;
        try {
          result = JSON.parse(line).result;
        } catch(e) {}
      }
    } else {
      let logs = await this.getJobLogs(jobName, pgContainer);
      for( let line of logs.split('\n') ) {
        if( line.startsWith(RESTORE_WARNING_MARKER) ) {
          warnings.push(line.replace(RESTORE_WARNING_MARKER, '').trim());
        }
      }
    }

    return {result, warnings};
  }

  /**
   * @method waitForJob
   * @description poll a k8s job until it succeeds, fails or times out
   *
   * @param {String} jobName job name
   * @param {Object} opts
   * @param {Number} opts.timeout timeout in ms.  Default config.backup.jobTimeoutHours (+5min)
   *
   * @returns {Promise<String>} succeeded, failed or timeout
   */
  async waitForJob(jobName, opts={}) {
    let timeout = opts.timeout || (config.backup.jobTimeoutHours * 60 * 60 * 1000) + (5 * 60 * 1000);
    let start = Date.now();
    let errors = 0;

    while( Date.now() - start < timeout ) {
      try {
        let job = await kubectl.get('job', jobName);
        errors = 0;
        let conditions = job.status?.conditions || [];
        if( (job.status?.succeeded || 0) > 0 || conditions.find(c => c.type === 'Complete' && c.status === 'True') ) {
          return 'succeeded';
        }
        if( (job.status?.failed || 0) > 0 || conditions.find(c => c.type === 'Failed' && c.status === 'True') ) {
          return 'failed';
        }
      } catch(e) {
        errors++;
        logger.warn('Error checking job status', {jobName, error: e.message});
        if( errors > 10 ) return 'failed';
      }
      await utils.sleep(config.backup.jobPollInterval);
    }

    return 'timeout';
  }

  /**
   * @method getJobLogs
   * @description get the logs for a job container
   *
   * @param {String} jobName job name
   * @param {String} container container name
   *
   * @returns {Promise<String>} logs, empty string on error
   */
  async getJobLogs(jobName, container) {
    try {
      await kubectl.init();
      return await kubectl.exec(`kubectl logs job/${jobName} -c ${container} --tail=1000`);
    } catch(e) {
      logger.warn('Unable to get job logs', {jobName, container, error: e.message});
      return '';
    }
  }

  /**
   * @method _deleteJob
   * @description delete a backup/restore job (pods and ephemeral disk) and its secret.
   * Errors are logged, not thrown.
   *
   * @param {String} jobName job name
   *
   * @returns {Promise<void>}
   */
  async _deleteJob(jobName) {
    try {
      await kubectl.delete('job', jobName, {cascade: 'foreground'});
    } catch(e) {
      if( !String(e.message).includes('NotFound') ) {
        logger.warn('Error deleting backup job', {jobName, error: e.message});
      }
    }
    try {
      await kubectl.delete('secret', jobName);
    } catch(e) {
      if( !String(e.message).includes('NotFound') ) {
        logger.warn('Error deleting backup job secret', {jobName, error: e.message});
      }
    }
  }

  /**
   * @method _track
   * @description track an in process backup/restore so only one runs per instance
   *
   * @param {String} instanceId instance id
   * @param {String} type BACKUP or RESTORE
   * @param {Object} record backup record
   * @param {Function} fn async function to run
   *
   * @returns {Promise<Object>} result of fn
   */
  _track(instanceId, type, record, fn) {
    let promise = (async () => {
      try {
        return await fn();
      } finally {
        delete this.running[instanceId];
      }
    })();
    this.running[instanceId] = {type, backupId: record.instance_backup_id, promise};

    // callers that do not wait should not cause unhandled rejections
    promise.catch(() => {});
    return promise;
  }

  /**
   * @method _dumpScript
   * @description bash script run in the instance postgres image to dump roles and
   * databases to /work.  Databases are passed via the DATABASES env variable (one per line).
   *
   * @returns {String}
   */
  _dumpScript() {
    return `set -eo pipefail
pg_dump --version > /work/pg_dump_version
echo "dumping roles"
pg_dumpall --roles-only -f /work/roles.sql
while IFS= read -r db; do
  if [ -z "$db" ]; then continue; fi
  echo "dumping database $db"
  pg_dump -Fc -f "/work/$db.backup" -d "$db"
done <<< "$DATABASES"
df -h /work
echo "dump complete"`;
  }

  /**
   * @method _restoreScript
   * @description bash script run in the instance postgres image to restore roles and
   * databases from /work.  pg_restore errors are reported as warnings so a single
   * non-fatal error (ex: existing role) does not abort the restore.
   *
   * @returns {String}
   */
  _restoreScript() {
    return `set -o pipefail
if [ ! -f /work/roles.sql ]; then echo "roles.sql not found"; exit 1; fi
echo "restoring roles"
psql -d postgres -f /work/roles.sql || echo "${RESTORE_WARNING_MARKER} roles"
if [ -f /work/postgres.backup ]; then
  echo "restoring database postgres"
  pg_restore --clean --if-exists -d postgres /work/postgres.backup || echo "${RESTORE_WARNING_MARKER} postgres"
fi
while IFS= read -r db; do
  if [ -z "$db" ]; then continue; fi
  echo "restoring database $db"
  # never drop a database for a dump that cannot be read
  if ! pg_restore -l "/work/$db.backup" > /dev/null; then
    echo "${RESTORE_WARNING_MARKER} $db"
    continue
  fi
  # the database must be dropped with no other sessions connected.  Clients reconnect right
  # after being terminated (ex: PostgREST pods still shutting down), so drop WITH (FORCE),
  # which terminates and drops in one statement (postgres 13+).
  # (psql only interpolates :"db" when the sql is read from stdin, not with -c)
  if psql -d postgres -qAt -v ON_ERROR_STOP=1 -v db="$db" > /dev/null <<'EOSQL'
DROP DATABASE IF EXISTS :"db" WITH (FORCE);
EOSQL
  then
    pg_restore --create -d postgres "/work/$db.backup" || echo "${RESTORE_WARNING_MARKER} $db"
  else
    # postgres < 13: terminate sessions and let pg_restore drop the database
    psql -d postgres -qAt -v db="$db" > /dev/null <<'EOSQL'
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = :'db' AND pid <> pg_backend_pid();
EOSQL
    pg_restore --clean --create --if-exists -d postgres "/work/$db.backup" || echo "${RESTORE_WARNING_MARKER} $db"
  fi
done < /work/databases.txt
echo "restore complete"`;
  }

  /**
   * @method _gcloud
   * @description run a gcloud storage command from the admin service without a shell
   *
   * @param {Array<String>} args arguments after 'gcloud storage'
   * @param {Object} opts
   * @param {Boolean} opts.impersonate impersonate the backup service account (if enabled)
   *
   * @returns {Promise<Object>} {code, stdout, stderr}
   */
  async _gcloud(args, opts={}) {
    if( config.k8s.platform === 'gke' ) {
      // ensures gcloud is authenticated with the admin service account
      await kubectl.init();
    }

    args = ['storage', ...args, '--quiet'];
    if( opts.impersonate && config.backup.impersonate ) {
      args.push('--impersonate-service-account='+config.backup.serviceAccount);
    }

    return new Promise(resolve => {
      execFile('gcloud', args, {maxBuffer: 10 * 1024 * 1024}, (error, stdout, stderr) => {
        resolve({
          code : error ? (error.code || 1) : 0,
          stdout : stdout || '',
          stderr : stderr || ''
        });
      });
    });
  }

  /**
   * @method _gcloudError
   * @description short error message from a gcloud response
   *
   * @param {Object} resp gcloud response
   *
   * @returns {String}
   */
  _gcloudError(resp) {
    let lines = (resp.stderr || '').split('\n')
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('WARNING'));
    return lines.length ? 'Error: '+lines.slice(-2).join(' ') : '';
  }

  /**
   * @method _tooLargeMessage
   * @description message for instances skipped for size
   *
   * @param {Number} bytes instance size
   *
   * @returns {String}
   */
  _tooLargeMessage(bytes) {
    return `Instance size ${(bytes / GB).toFixed(1)}GB exceeds the ${config.backup.maxSizeGb}GB limit for PG Farm backups. `+
      'Configure a custom backup location (gs:// bucket) to enable backups.';
  }

  /**
   * @method _formatRecord
   * @description api friendly backup record
   *
   * @param {Object} record backup record row
   *
   * @returns {Object|null}
   */
  _formatRecord(record) {
    if( !record ) return null;
    return {
      backupId : record.instance_backup_id,
      type : record.type,
      status : record.status,
      trigger : record.trigger,
      requestedBy : record.requested_by,
      period : record.period,
      location : record.location,
      customLocation : record.custom_location,
      dbSizeBytes : record.db_size_bytes !== null ? Number(record.db_size_bytes) : null,
      dumpSizeBytes : record.dump_size_bytes !== null ? Number(record.dump_size_bytes) : null,
      startedAt : record.started_at,
      completedAt : record.completed_at,
      message : record.message
    };
  }

}

const inst = new BackupModel();
export default inst;
export { BackupError };
