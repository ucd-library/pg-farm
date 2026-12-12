import {BaseService} from '@ucd-lib/cork-app-utils';
import AdminStore from '../stores/AdminStore.js';
import payload from '../payload.js';
import {config} from '../config.js'
import serviceUtils from './utils.js';


class AdminService extends BaseService {

  constructor() {
    super();
    this.store = AdminStore;
    this.basePath = `${config.host}/api/admin`;
  }

  async getConnections() {
    let ido = {action: 'get-connections'};
    let id = payload.getKey(ido);

    await this.checkRequesting(
      id, this.store.data.actions,
      () => this.request({
          url: `${this.basePath}/connections`,
          fetchOptions: {
            headers: serviceUtils.authHeader()
          },
          onLoading: request => this.store.onConnectionsUpdate(ido, {request}),
          onLoad: payload => this.store.onConnectionsUpdate(ido, {payload: payload.body}),
          onError: error => this.store.onConnectionsUpdate(ido, {error})
        })
    );

    return this.store.data.actions.get(id);
  }

  async getConnectionLog(sessionId) {
    let ido = {action: 'get-connection-log'};
    let id = payload.getKey(ido);

    await this.checkRequesting(
      id, this.store.data.actions,
      () => this.request({
          url: `${this.basePath}/connection-log/${sessionId}`,
          fetchOptions: {
            headers: serviceUtils.authHeader()
          },
          onLoading: request => this.store.onConnectionLogUpdate(ido, {request}),
          onLoad: payload => this.store.onConnectionLogUpdate(ido, {payload: payload.body}),
          onError: error => this.store.onConnectionLogUpdate(ido, {error})
        })
    );

    return this.store.data.actions.get(id);
  }

  async sleep() {
    let ido = {action: 'sleep-instances'};
    let id = payload.getKey(ido);

    await this.checkRequesting(
      id, this.store.data.actions,
      () => this.request({
          url: `${config.host}/api/instance/sleep`,
          fetchOptions: {
            method : 'POST',
            headers: serviceUtils.authHeader()
          },
          onLoading: request => this.store.onSleepUpdate(ido, {request}),
          onLoad: payload => this.store.onSleepUpdate(ido, {payload: payload.body}),
          onError: error => this.store.onSleepUpdate(ido, {error})
        })
    );

    return this.store.data.actions.get(id);
  }

  /**
   * @method publicUserReport
   * @description Get the public user report for all instances
   *
   * @param {Object} opts
   * @param {Boolean} opts.details optional.  include permission summary counts for running instances
   *
   * @returns {Promise<Object>}
   */
  async publicUserReport(opts={}) {
    let ido = {action: 'public-user-report'+(opts.details ? '-details' : '')};
    let id = payload.getKey(ido);

    let qs = {};
    if( opts.details ) qs.details = 'true';

    await this.request({
      url: `${this.basePath}/public-user-report`,
      qs,
      fetchOptions: {
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onPublicUserReportUpdate(ido, {request}),
      onLoad: payload => this.store.onPublicUserReportUpdate(ido, {payload: payload.body}),
      onError: error => this.store.onPublicUserReportUpdate(ido, {error})
    });

    return this.store.data.actions.get(id);
  }

  /**
   * @method backupReport
   * @description Get the backup report for all instances
   *
   * @returns {Promise<Object>}
   */
  async backupReport() {
    let ido = {action: 'backup-report'};
    let id = payload.getKey(ido);

    await this.request({
      url: `${this.basePath}/backups`,
      fetchOptions: {
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onBackupReportUpdate(ido, {request}),
      onLoad: payload => this.store.onBackupReportUpdate(ido, {payload: payload.body}),
      onError: error => this.store.onBackupReportUpdate(ido, {error})
    });

    return this.store.data.actions.get(id);
  }

  /**
   * @method runBackups
   * @description Start the monthly backup of all instances now
   *
   * @returns {Promise<Object>}
   */
  async runBackups() {
    let ido = {action: 'backup-run'};
    let id = payload.getKey(ido);

    await this.request({
      url: `${this.basePath}/backups/run`,
      fetchOptions: {
        method : 'POST',
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onBackupRunUpdate(ido, {request}),
      onLoad: payload => this.store.onBackupRunUpdate(ido, {payload: payload.body}),
      onError: error => this.store.onBackupRunUpdate(ido, {error})
    });

    return this.store.data.actions.get(id);
  }

  /**
   * @method passwordRotationReport
   * @description Get the password rotation status for all instances
   *
   * @returns {Promise<Object>}
   */
  async passwordRotationReport() {
    let ido = {action: 'password-rotation-report'};
    let id = payload.getKey(ido);

    await this.request({
      url: `${this.basePath}/password-rotation`,
      fetchOptions: {
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onPasswordRotationReportUpdate(ido, {request}),
      onLoad: payload => this.store.onPasswordRotationReportUpdate(ido, {payload: payload.body}),
      onError: error => this.store.onPasswordRotationReportUpdate(ido, {error})
    });

    return this.store.data.actions.get(id);
  }

  /**
   * @method rotatePasswords
   * @description Start the weekly password rotation of all instances now
   *
   * @returns {Promise<Object>}
   */
  async rotatePasswords() {
    let ido = {action: 'password-rotation-run'};
    let id = payload.getKey(ido);

    await this.request({
      url: `${this.basePath}/password-rotation/run`,
      fetchOptions: {
        method : 'POST',
        headers: serviceUtils.authHeader()
      },
      json: true,
      onLoading: request => this.store.onPasswordRotationRunUpdate(ido, {request}),
      onLoad: payload => this.store.onPasswordRotationRunUpdate(ido, {payload: payload.body}),
      onError: error => this.store.onPasswordRotationRunUpdate(ido, {error})
    });

    return this.store.data.actions.get(id);
  }

  async updateUcdIamProfile(user) {
    let ido = {action: 'update-ucd-iam-profile', user};
    let id = payload.getKey(ido);

    await this.checkRequesting(
      id, this.store.data.actions,
      () => this.request({
          url: `${this.basePath}/ucd-iam-profile/${user}`,
          fetchOptions: {
            method : 'PUT',
            headers: serviceUtils.authHeader()
          },
          onLoading: request => this.store.onUcdIamProfileUpdate(ido, {request}),
          onLoad: payload => this.store.onUcdIamProfileUpdate(ido, {payload: payload.body}),
          onError: error => this.store.onUcdIamProfileUpdate(ido, {error})
        })
    );

    return this.store.data.actions.get(id);
  }

}

const service = new AdminService();
export default service;
