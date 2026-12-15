import {Router} from 'express';
import {admin as model, instance as instanceModel, backup, database, publicUser, passwordRotation} from '../../../../models/index.js';
import config from '../../../../lib/config.js';
import keycloak from '../../../../lib/keycloak.js';
import client from '../../../../lib/pg-admin-client.js';
import handleError from '../handle-errors.js';
import {middleware as contextMiddleware, requireContext} from '../../../../lib/context.js';
import isInstanceAlive from '../middleware/instance-alive.js';

const router = Router();

router.get('/', async (req, res) => {
  try {
    let resp = await instanceModel.list(req.query);
    res.json(resp);
  } catch(e) {
    handleError(res, e);
  }
});

router.get('/:organization/:instance',
  contextMiddleware,
  keycloak.protect('instance-user'),
  isInstanceAlive({useAliveFlag: true}),
  async (req, res) => {
  try {
    let resp = req.context.instance;

    delete resp.organization_id;
    resp.organization = req.context.organization;

    resp.databases = (await client.getInstanceDatabases(req.context) || [])
      .map(d => ({
        database_id: d.database_id,
        name: d.name,
        title: d.title,
        short_description: d.short_description,
        icon: d.icon,
        brand_color: d.brand_color,
        description: d.description,
        url: d.url,
        tags: d.tags,
        discoverable: d.discoverable,
        created_at: d.created_at,
        updated_at: d.updated_at
      }));

    resp.publicUserEnabled = await client.isPublicUserEnabled(resp.instance_id);
    resp.lastBackup = await backup.getLastBackupSummary(resp.instance_id);

    let lastEvent = await client.getLastDatabaseEvent(resp.instance_id);
    if( lastEvent ) {
      resp.lastDatabaseEvent = {
        event_type : lastEvent.event_type,
        timestamp : lastEvent.timestamp,
        database_name : lastEvent.database_name,
        database_id : lastEvent.database_id
      }
    }

    if( req.context.requestorRoles?.instance === 'ADMIN' || req.context.requestorRoles?.organization === 'ADMIN' ) {
      resp.podStatus = await instanceModel.getPodStatus(req.context);
    }

    res.json(resp);
  } catch(e) {
    handleError(res, e);
  }
});

router.post('/',
  contextMiddleware,
  keycloak.protect('admin'),
  async (req, res) => {
  try {
    let result = await instanceModel.create(req.context, req.body);
    res.status(201).json(result);
  } catch(e) {
    handleError(res, e);
  }
});

router.put('/:organization/:instance/user/:user',
  contextMiddleware,
  keycloak.protect('instance-admin'),
  isInstanceAlive(),
  async (req, res) => {

  try {
    let user = req.params.user;
    let parent = req.query.parent;

    if( user === config.pgInstance.publicRole.username ) {
      return res.status(400).json({message: reservedPublicUserMessage()});
    }

    // do not let api create special users, for now
    let type = req.query.type || 'USER';
    if( type !== 'USER' && type !== 'ADMIN' && type !== 'SERVICE_ACCOUNT') {
      throw new Error('Invalid type: '+type);
    }
    const userArg = {username: user, type, parent};
    await model.createUser(req.context, userArg);
    res.json({success: true});
  } catch(e) {
    handleError(res, e);
  }
});

router.patch('/:organization/:instance/user/:user',
  contextMiddleware,
  keycloak.protect('instance-admin'),
  async (req, res) => {

  try {
    let user = req.params.user;

    // do not let api create special users, for now
    let type = req.query.type || 'USER';
    if( type !== 'USER' && type !== 'ADMIN') {
      throw new Error('Invalid type: '+type);
    }

    await model.updateUser(req.context, user, type);
    res.json({success: true});
  } catch(e) {
    handleError(res, e);
  }
});

router.delete('/:organization/:instance/user/:user',
  contextMiddleware,
  keycloak.protect('instance-admin'),
  isInstanceAlive(),
  async (req, res) => {

  try {
    let user = req.params.user;

    if( user === config.pgInstance.publicRole.username ) {
      return res.status(400).json({message: reservedPublicUserMessage()});
    }

    if( user === (req.user.username || req.user.preferred_username) ) {
      throw new Error('Cannot delete yourself');
    }

    let success = await model.deleteUser(req.context, user);
    res.status(204).json({success});
  } catch(e) {
    handleError(res, e);
  }
});

/**
 * @function reservedPublicUserMessage
 * @description Error message for attempts to add/remove the reserved public user
 * through the generic user routes.
 *
 * @returns {String}
 */
function reservedPublicUserMessage() {
  return `The ${config.pgInstance.publicRole.username} user is reserved. `+
    `Use the /public-user endpoint (pgfarm instance public-user) to enable or disable it.`;
}

/** Public user status and permission summary **/
router.get('/:organization/:instance/public-user',
  contextMiddleware,
  requireContext('organization', 'instance'),
  keycloak.protect('instance-admin'),
  async (req, res) => {
  try {
    let summary = await publicUser.getPermissionSummary(req.context);
    res.json(summary);
  } catch(e) {
    handleError(res, e);
  }
});

/** Enable public user.  ?dryRun=true returns planned steps only **/
router.put('/:organization/:instance/public-user',
  contextMiddleware,
  requireContext('organization', 'instance'),
  keycloak.protect('instance-admin'),
  isInstanceAlive(),
  async (req, res) => {
  try {
    let result = await publicUser.enable(req.context, {
      dryRun : req.query.dryRun === 'true'
    });
    res.json(result);
  } catch(e) {
    handleError(res, e, e.result);
  }
});

/** Disable (remove) public user.  ?dryRun=true returns permission summary and planned steps only **/
router.delete('/:organization/:instance/public-user',
  contextMiddleware,
  requireContext('organization', 'instance'),
  keycloak.protect('instance-admin'),
  isInstanceAlive(),
  async (req, res) => {
  try {
    let result = await publicUser.disable(req.context, {
      dryRun : req.query.dryRun === 'true'
    });
    res.json(result);
  } catch(e) {
    handleError(res, e, e.result);
  }
});

router.post('/:organization/:instance/stop',
  contextMiddleware,
  requireContext('organization', 'instance'),
  keycloak.protect('instance-admin'),
  async (req, res) => {
  try {
    let resp = await model.stopInstance(req.context);

    res.status(200).json({success: true});
  } catch(e) {
    handleError(res, e);
  }
});

router.post('/:organization/:instance/start',
  contextMiddleware,
  requireContext('organization', 'instance'),
  keycloak.protect('instance-admin'),
  async (req, res) => {
  try {
    let force = req.query.force === 'true';

    let resp = await model.startInstance(req.context, {force});
    if( resp.starting ) {
      await resp.instance;
      await resp.pgrest;
    }
    res.status(200).json({success: true});
  } catch(e) {
    handleError(res, e);
  }
});

router.post('/:organization/:instance/restart',
  contextMiddleware,
  requireContext('organization', 'instance'),
  keycloak.protect('instance-admin'),
  async (req, res) => {
  try {
    let resp = await instanceModel.restart(req.context);
    res.status(200).json(resp);
  } catch(e) {
    handleError(res, e);
  }
});

router.patch('/:organization/:instance/priority/:priority',
  contextMiddleware,
  keycloak.protect('admin'),
  async (req, res) => {
  try {
    let resp = await instanceModel.updatePriority(req.context, req.params.priority, req.query.apply === 'true');
    res.status(200).json(resp);
  } catch(e) {
    handleError(res, e);
  }
});

router.post('/:organization/:instance/sync-users',
  contextMiddleware,
  requireContext('organization', 'instance'),
  keycloak.protect('admin'),
  isInstanceAlive(),
  async (req, res) => {
  try {

    let rotate = req.query['update-passwords'] === 'true';
    let restartPgRest = req.query['hard-reset'] === 'true' ? true : undefined;

    // a rotation is recorded in the password rotation status, a plain sync is not
    let result = rotate ?
      await passwordRotation.rotate(req.context, {restartPgRest}) :
      await instanceModel.syncUsers(req.context, {restartPgRest});

    res.json(result);
  } catch(e) {
    handleError(res, e);
  }
});

/**
 * @function handleBackupError
 * @description send backup model errors with their http status code (rate limit,
 * conflict, validation), otherwise fall back to the default error handler.
 *
 * @param {Object} res express response
 * @param {Error} e error
 *
 * @returns {void}
 */
function handleBackupError(res, e) {
  if( e instanceof backup.BackupError ) {
    return res.status(e.status).json({message: e.message});
  }
  handleError(res, e);
}

/**
 * @function isPgFarmAdmin
 * @description true if the requestor has the pgfarm admin role
 *
 * @param {Object} req express request
 *
 * @returns {Boolean}
 */
function isPgFarmAdmin(req) {
  return (req.user?.roles || []).includes('admin');
}

/** Backup status: location config, last backup, running jobs and history **/
router.get('/:organization/:instance/backup',
  contextMiddleware,
  requireContext('organization', 'instance'),
  keycloak.protect('instance-admin'),
  async (req, res) => {
  try {
    let resp = await backup.getStatus(req.context);
    if( !isPgFarmAdmin(req) ) {
      resp.userBackup.rateLimited = true;
      backup.redactDefaultLocation(resp);
    } else {
      resp.userBackup = {allowed: true, nextAllowedAt: null, rateLimited: false};
    }
    res.json(resp);
  } catch(e) {
    handleBackupError(res, e);
  }
});

/** Set a custom gs:// backup location.  Body: {gcsPath} **/
router.put('/:organization/:instance/backup/config',
  contextMiddleware,
  requireContext('organization', 'instance'),
  keycloak.protect('instance-admin'),
  async (req, res) => {
  try {
    let gcsPath = req.body?.gcsPath;
    if( !gcsPath ) {
      return res.status(400).json({message: 'gcsPath is required.  Use DELETE to revert to the PG Farm backup location.'});
    }
    let resp = await backup.setConfig(req.context, gcsPath);
    if( !isPgFarmAdmin(req) ) backup.redactDefaultLocation(resp);
    res.json(resp);
  } catch(e) {
    handleBackupError(res, e);
  }
});

/** Test access to a custom gs:// backup location without saving it.  Body: {gcsPath},
 * defaults to the saved custom location **/
router.post('/:organization/:instance/backup/config/test',
  contextMiddleware,
  requireContext('organization', 'instance'),
  keycloak.protect('instance-admin'),
  async (req, res) => {
  try {
    let resp = await backup.testLocation(req.context, req.body?.gcsPath);
    res.json(resp);
  } catch(e) {
    handleBackupError(res, e);
  }
});

/** Revert to the PG Farm default backup location **/
router.delete('/:organization/:instance/backup/config',
  contextMiddleware,
  requireContext('organization', 'instance'),
  keycloak.protect('instance-admin'),
  async (req, res) => {
  try {
    let resp = await backup.setConfig(req.context, null);
    if( !isPgFarmAdmin(req) ) backup.redactDefaultLocation(resp);
    res.json(resp);
  } catch(e) {
    handleBackupError(res, e);
  }
});

/** Start a backup.  Instance admins are rate limited, pgfarm admins are not **/
router.post('/:organization/:instance/backup',
  contextMiddleware,
  requireContext('organization', 'instance'),
  keycloak.protect('instance-admin'),
  async (req, res) => {
  try {
    let {record, promise} = await backup.backup(req.context, {
      trigger : isPgFarmAdmin(req) ? 'ADMIN' : 'USER'
    });
    promise.catch(() => {}); // errors are recorded on the backup record
    let resp = backup._formatRecord(record);
    if( !isPgFarmAdmin(req) ) backup.redactDefaultLocation(resp);
    res.status(202).json(resp);
  } catch(e) {
    handleBackupError(res, e);
  }
});

/** Archive an instance: backup to the archive folder then stop in the ARCHIVE state **/
router.post('/:organization/:instance/archive',
  contextMiddleware,
  requireContext('organization', 'instance'),
  keycloak.protect('admin'),
  async (req, res) => {
  try {
    let {record, promise} = await backup.archive(req.context);
    promise.catch(() => {});
    res.status(202).json(backup._formatRecord(record));
  } catch(e) {
    handleBackupError(res, e);
  }
});

/** Restore an instance.  Body: {period, location, diskSize} all optional, defaults to the last backup **/
router.post('/:organization/:instance/restore',
  contextMiddleware,
  requireContext('organization', 'instance'),
  keycloak.protect('admin'),
  async (req, res) => {
  try {
    let {record, promise} = await model.restoreInstance(req.context, {
      period : req.body?.period,
      location : req.body?.location,
      diskSize : req.body?.diskSize
    });
    promise.catch(() => {});
    res.status(202).json(backup._formatRecord(record));
  } catch(e) {
    handleBackupError(res, e);
  }
});

router.post('/sleep',
  contextMiddleware,
  keycloak.protect('admin'),
  async (req, res) => {
  try {
    await model.sleepInstances(req.context);
    res.status(200).send('ok');
  } catch(e) {
    handleError(res, e);
  }
});

router.post('/:organization/:instance/resize',
  contextMiddleware,
  requireContext('organization', 'instance'),
  keycloak.protect('admin'),
  async (req, res) => {
  try {
    let resp = await instanceModel.resizeVolume(req.context, req.query.size);
    res.status(200).json(resp);
  } catch(e) {
    handleError(res, e);
  }
});


export default router;
