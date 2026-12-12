import {BaseModel} from '@ucd-lib/cork-app-utils';
import AdminService from '../services/AdminService.js';
import AdminStore from '../stores/AdminStore.js';

class AdminModel extends BaseModel {

  constructor() {
    super();

    this.store = AdminStore;
    this.service = AdminService;

    this.register('AdminModel');
  }

  getConnections() {
    return this.service.getConnections();
  }

  getConnectionLog(sessionId) {
    return this.service.getConnectionLog(sessionId);
  }

  sleep(ms) {
    return this.service.sleep(ms);
  }

  /**
   * @method publicUserReport
   * @description Get a report of all instances with public user enabled state and
   * public SQL login activity
   *
   * @param {Object} opts
   * @param {Boolean} opts.details optional.  include permission summary counts for running instances
   *
   * @returns {Promise<Object>}
   */
  publicUserReport(opts={}) {
    return this.service.publicUserReport(opts);
  }

  /**
   * @method backupReport
   * @description Get a report of all instances with backup location, last backup
   * attempt and last successful backup
   *
   * @returns {Promise<Object>}
   */
  backupReport() {
    this.store.data.actions.purge();
    return this.service.backupReport();
  }

  /**
   * @method runBackups
   * @description Start the monthly backup of all instances now
   *
   * @returns {Promise<Object>}
   */
  runBackups() {
    this.store.data.actions.purge();
    return this.service.runBackups();
  }

  /**
   * @method passwordRotationReport
   * @description Get the password rotation status for all instances
   *
   * @returns {Promise<Object>}
   */
  passwordRotationReport() {
    this.store.data.actions.purge();
    return this.service.passwordRotationReport();
  }

  /**
   * @method rotatePasswords
   * @description Start the weekly password rotation of all instances now
   *
   * @returns {Promise<Object>}
   */
  rotatePasswords() {
    this.store.data.actions.purge();
    return this.service.rotatePasswords();
  }

  /**
   * @description Fetches the UCD IAM profile for the user and stores it in the admin database
   * @param {String} user - kerberos username
   * @returns
   */
  updateUcdIamProfile(user) {
    return this.service.updateUcdIamProfile(user);
  }

}

const model = new AdminModel();
export default model;
