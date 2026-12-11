import {BaseService} from '@ucd-lib/cork-app-utils';
import InstanceStore from '../stores/InstanceStore.js';
import {config} from '../config.js'
import payload from '../payload.js';
import serviceUtils from './utils.js';

class InstanceService extends BaseService {

  constructor() {
    super();
    this.store = InstanceStore;
    this.basePath = `${serviceUtils.host}/api/instance`;
  }

  async create(opts) {
    let instance = opts.name;
    let org = opts.organization;
    let id = payload.getKey({org, instance});

    await this.request({
      url: `${this.basePath}`,
      fetchOptions: {
        method : 'POST',
        body: opts,
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onCreateUpdate({org, instance}, {request}),
      onLoad: payload => this.store.onCreateUpdate({org, instance}, {payload: payload.body}),
      onError: error => this.store.onCreateUpdate({org, instance}, {error})
    });

    return this.store.data.create.get(id);
  }

  async list(opts={}) {
    let id = JSON.stringify(opts);

    await this.request({
      url: `${this.basePath}`,
      qs: opts,
      fetchOptions: {
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onListUpdate({id, request}),
      onLoad: payload => this.store.onListUpdate({id, payload: payload.body}),
      onError: error => this.store.onListUpdate({id, error})
    });

    return this.store.data.list.get(id);
  }

  async get(org, instance) {
    let ido = {org, instance};
    let id = payload.getKey(ido);

    await this.checkRequesting(
      id, this.store.data.get,
      () => this.request({
        url: `${this.basePath}/${org}/${instance}`,
        fetchOptions: {
          headers: serviceUtils.authHeader()
        },
        json: true,
        onLoading: request => this.store.onGetUpdate(ido, {request}),
        onLoad: payload => this.store.onGetUpdate(ido, {payload: payload.body}),
        onError: error => this.store.onGetUpdate(ido, {error})
      })
    );

    return this.store.data.get.get(id);
  }

  async addUser(org, instance, user, opts) {
    let ido = {org, instance, user};
    let id = payload.getKey(ido);

    let flags = {};
    if( opts.admin ) flags.type = 'ADMIN';
    else if( opts.serviceAccount ) flags.type = 'SERVICE_ACCOUNT';
    if( opts.parent ) flags.parent = opts.parent;

    await this.request({
      url: `${this.basePath}/${org}/${instance}/user/${user}`,
      qs: flags,
      fetchOptions: {
        method : 'PUT',
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onUserAddUpdate(ido, {request}),
      onLoad: payload => this.store.onUserAddUpdate(ido, {payload: payload.body}),
      onError: error => this.store.onUserAddUpdate(ido, {error})
    });

    return this.store.data.addUser.get(id);
  }

  async updateUser(org, instance, user, opts) {
    let ido = {org, instance, user, action: 'update-user'};
    let id = payload.getKey(ido);
    let flags = {
      type: opts.type
    };

    await this.request({
      url: `${this.basePath}/${org}/${instance}/user/${user}`,
      qs: flags,
      fetchOptions: {
        method : 'PATCH',
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onUserUpdateUpdate(ido, {request}),
      onLoad: payload => this.store.onUserUpdateUpdate(ido, {payload: payload.body}),
      onError: error => this.store.onUserUpdateUpdate(ido, {error})
    });

    return this.store.data.actions.get(id);
  }

  async deleteUser(org, instance, user) {
    let ido = {org, instance, user, action: 'delete-user'};
    let id = payload.getKey(ido);

    await this.request({
      url: `${this.basePath}/${org}/${instance}/user/${user}`,
      fetchOptions: {
        method : 'DELETE',
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onUserDeleteUpdate(ido, {request}),
      onLoad: payload => this.store.onUserDeleteUpdate(ido, {payload: payload.body}),
      onError: error => this.store.onUserDeleteUpdate(ido, {error})
    });

    return this.store.data.actions.get(id);
  }

  /**
   * @method getPublicUser
   * @description Get the public user status and permission summary for an instance
   *
   * @param {String} org organization name
   * @param {String} instance instance name
   *
   * @returns {Promise<Object>}
   */
  async getPublicUser(org, instance) {
    let ido = {org, instance, action: 'public-user-get'};
    let id = payload.getKey(ido);

    await this.request({
      url: `${this.basePath}/${org}/${instance}/public-user`,
      fetchOptions: {
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onPublicUserUpdate(ido, {request}),
      onLoad: payload => this.store.onPublicUserUpdate(ido, {payload: payload.body}),
      onError: error => this.store.onPublicUserUpdate(ido, {error})
    });

    return this.store.data.publicUser.get(id);
  }

  /**
   * @method setPublicUser
   * @description Enable or disable (remove) the public user for an instance
   *
   * @param {String} org organization name
   * @param {String} instance instance name
   * @param {Boolean} enabled true to enable, false to disable
   * @param {Object} opts
   * @param {Boolean} opts.dryRun optional.  if true, only return the planned changes
   *
   * @returns {Promise<Object>}
   */
  async setPublicUser(org, instance, enabled, opts={}) {
    let action = (enabled ? 'public-user-enable' : 'public-user-disable')+(opts.dryRun ? '-dry-run' : '');
    let ido = {org, instance, action};
    let id = payload.getKey(ido);

    let qs = {};
    if( opts.dryRun ) qs.dryRun = 'true';

    await this.request({
      url: `${this.basePath}/${org}/${instance}/public-user`,
      qs,
      fetchOptions: {
        method : enabled ? 'PUT' : 'DELETE',
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onPublicUserActionUpdate(ido, {request}),
      onLoad: payload => this.store.onPublicUserActionUpdate(ido, {payload: payload.body}),
      onError: error => this.store.onPublicUserActionUpdate(ido, {error})
    });

    return this.store.data.publicUserActions.get(id);
  }

  async start(org, instance, opts) {
    let id = payload.getKey({org, instance});

    let flags = {};
    if( opts.force ) flags.force = true;

    await this.request({
      url: `${this.basePath}/${org}/${instance}/start`,
      qs: flags,
      fetchOptions: {
        method : 'POST',
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onStartUpdate({org, instance}, {request}),
      onLoad: payload => this.store.onStartUpdate({org, instance}, {payload: payload.body}),
      onError: error => this.store.onStartUpdate({org, instance}, {error})
    });

    return this.store.data.start.get(id);
  }

  async stop(org, instance) {
    let id = payload.getKey({org, instance});


    await this.request({
      url: `${this.basePath}/${org}/${instance}/stop`,
      fetchOptions: {
        method : 'POST',
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onStopUpdate({org, instance}, {request}),
      onLoad: payload => this.store.onStopUpdate({org, instance}, {payload: payload.body}),
      onError: error => this.store.onStopUpdate({org, instance}, {error})
    });

    return this.store.data.stop.get(id);
  }

  async restart(org, instance) {
    let id = payload.getKey({org, instance});

    await this.request({
      url: `${this.basePath}/${org}/${instance}/restart`,
      fetchOptions: {
        method : 'POST',
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onRestartUpdate({org, instance}, {request}),
      onLoad: payload => this.store.onRestartUpdate({org, instance}, {payload: payload.body}),
      onError: error => this.store.onRestartUpdate({org, instance}, {error})
    });

    return this.store.data.restart.get(id);
  }

  async updatePriority(org, instance, priority, apply=false) {
    let id = payload.getKey({org, instance});

    let opts = {};
    if( apply ) opts.apply = true;

    await this.request({
      url: `${this.basePath}/${org}/${instance}/priority/${priority}`,
      fetchOptions: {
        method : 'PATCH',
        headers: serviceUtils.authHeader()
      },
      qs: opts,
      json: true,
      onLoading: request => this.store.onPriorityUpdate({org, instance}, {request}),
      onLoad: payload => this.store.onPriorityUpdate({org, instance}, {payload: payload.body}),
      onError: error => this.store.onPriorityUpdate({org, instance}, {error})
    });

    return this.store.data.priority.get(id);
  }

  /**
   * @method getBackupStatus
   * @description Get the backup status for an instance: location config, last backup,
   * running jobs, on demand backup rate limit and recent history
   *
   * @param {String} org organization name
   * @param {String} instance instance name
   *
   * @returns {Promise<Object>}
   */
  async getBackupStatus(org, instance) {
    let ido = {org, instance};
    let id = payload.getKey(ido);

    await this.request({
      url: `${this.basePath}/${org}/${instance}/backup`,
      fetchOptions: {
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onBackupStatusUpdate(ido, {request}),
      onLoad: payload => this.store.onBackupStatusUpdate(ido, {payload: payload.body}),
      onError: error => this.store.onBackupStatusUpdate(ido, {error})
    });

    return this.store.data.backupStatus.get(id);
  }

  /**
   * @method setBackupConfig
   * @description Set (gcsPath) or clear (null) the custom gs:// backup location for an instance
   *
   * @param {String} org organization name
   * @param {String} instance instance name
   * @param {String|null} gcsPath gs:// path, or null to use the PG Farm backup location
   *
   * @returns {Promise<Object>}
   */
  async setBackupConfig(org, instance, gcsPath) {
    let ido = {org, instance, action: gcsPath ? 'backup-config-set' : 'backup-config-clear'};
    let id = payload.getKey(ido);

    let fetchOptions = {
      method : gcsPath ? 'PUT' : 'DELETE',
      headers: serviceUtils.authHeader()
    };
    if( gcsPath ) fetchOptions.body = {gcsPath};

    await this.request({
      url: `${this.basePath}/${org}/${instance}/backup/config`,
      fetchOptions,
      json: true,
      onLoading: request => this.store.onBackupConfigUpdate(ido, {request}),
      onLoad: payload => this.store.onBackupConfigUpdate(ido, {payload: payload.body}),
      onError: error => this.store.onBackupConfigUpdate(ido, {error})
    });

    return this.store.data.backupConfig.get(id);
  }

  /**
   * @method testBackupConfig
   * @description Test that the PG Farm backup service account can use a custom gs:// backup
   * location (bucket, region, write/read/delete a test file) without saving it
   *
   * @param {String} org organization name
   * @param {String} instance instance name
   * @param {String} gcsPath gs:// path.  Optional, defaults to the saved custom location
   *
   * @returns {Promise<Object>}
   */
  async testBackupConfig(org, instance, gcsPath) {
    let ido = {org, instance, action: 'backup-config-test', gcsPath: gcsPath || ''};
    let id = payload.getKey(ido);

    await this.request({
      url: `${this.basePath}/${org}/${instance}/backup/config/test`,
      fetchOptions: {
        method : 'POST',
        headers: serviceUtils.authHeader(),
        body : gcsPath ? {gcsPath} : {}
      },
      json: true,
      onLoading: request => this.store.onBackupConfigUpdate(ido, {request}),
      onLoad: payload => this.store.onBackupConfigUpdate(ido, {payload: payload.body}),
      onError: error => this.store.onBackupConfigUpdate(ido, {error})
    });

    return this.store.data.backupConfig.get(id);
  }

  /**
   * @method backup
   * @description Start a backup of an instance.  Instance admins are limited to one
   * on demand backup per day.
   *
   * @param {String} org organization name
   * @param {String} instance instance name
   *
   * @returns {Promise<Object>}
   */
  async backup(org, instance) {
    let id = payload.getKey({org, instance});

    await this.request({
      url: `${this.basePath}/${org}/${instance}/backup`,
      fetchOptions: {
        method : 'POST',
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onBackupUpdate({org, instance}, {request}),
      onLoad: payload => this.store.onBackupUpdate({org, instance}, {payload: payload.body}),
      onError: error => this.store.onBackupUpdate({org, instance}, {error})
    });

    return this.store.data.backup.get(id);
  }

  /**
   * @method archive
   * @description Archive an instance (backup then stop).  PG Farm admin only.
   *
   * @param {String} org organization name
   * @param {String} instance instance name
   *
   * @returns {Promise<Object>}
   */
  async archive(org, instance) {
    let id = payload.getKey({org, instance});

    await this.request({
      url: `${this.basePath}/${org}/${instance}/archive`,
      fetchOptions: {
        method : 'POST',
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onArchiveUpdate({org, instance}, {request}),
      onLoad: payload => this.store.onArchiveUpdate({org, instance}, {payload: payload.body}),
      onError: error => this.store.onArchiveUpdate({org, instance}, {error})
    });

    return this.store.data.archive.get(id);
  }

  /**
   * @method restore
   * @description Restore an instance from a backup.  PG Farm admin only.
   *
   * @param {String} org organization name
   * @param {String} instance instance name
   * @param {Object} opts
   * @param {String} opts.period optional YYYY-MM backup period.  Defaults to the last backup
   * @param {String} opts.location optional full gs:// backup folder
   * @param {String} opts.diskSize optional work disk size, ex: 50Gi
   *
   * @returns {Promise<Object>}
   */
  async restore(org, instance, opts={}) {
    let id = payload.getKey({org, instance});

    let body = {};
    for( let key of ['period', 'location', 'diskSize'] ) {
      if( opts[key] ) body[key] = opts[key];
    }

    await this.request({
      url: `${this.basePath}/${org}/${instance}/restore`,
      fetchOptions: {
        method : 'POST',
        body,
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onRestoreUpdate({org, instance}, {request}),
      onLoad: payload => this.store.onRestoreUpdate({org, instance}, {payload: payload.body}),
      onError: error => this.store.onRestoreUpdate({org, instance}, {error})
    });

    return this.store.data.restore.get(id);
  }

  async resize(org, instance, size) {
    let id = payload.getKey({org, instance});

    await this.request({
      url: `${this.basePath}/${org}/${instance}/resize`,
      fetchOptions: {
        method : 'POST',
        body: {size},
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onResizeUpdate({org, instance}, {request}),
      onLoad: payload => this.store.onResizeUpdate({org, instance}, {payload: payload.body}),
      onError: error => this.store.onResizeUpdate({org, instance}, {error})
    });

    return this.store.data.resize.get(id);
  }

  async syncUsers(org, instance, opts) {
    let id = payload.getKey({org, instance});

    let flags = {};
    if( opts.rotatePasswords ) flags['update-passwords'] = true;
    if( opts.hardReset ) flags['hard-reset'] = true;

    await this.request({
      url: `${this.basePath}/${org}/${instance}/sync-users`,
      fetchOptions: {
        method : 'POST',
        headers: serviceUtils.authHeader()
      },
      qs : flags,
      json: true,
      onLoading: request => this.store.onSyncUsersUpdate({org, instance}, {request}),
      onLoad: payload => this.store.onSyncUsersUpdate({org, instance}, {payload: payload.body}),
      onError: error => this.store.onSyncUsersUpdate({org, instance}, {error})
    });

    return this.store.data.syncUsers.get(id);
  }

}

const service = new InstanceService();
export default service;
