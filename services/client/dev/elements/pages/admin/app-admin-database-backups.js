import { LitElement } from 'lit';
import {render, styles} from "./app-admin-database-backups.tpl.js";
import {Mixin, MainDomElement} from '@ucd-lib/theme-elements/utils/mixins';
import { LitCorkUtils } from '@ucd-lib/cork-app-utils';

import PageDataController from '@ucd-lib/pgfarm-client/controllers/PageDataController.js';
import IdGenerator from '@ucd-lib/pgfarm-client/utils/IdGenerator.js';

/**
 * @class AppAdminDatabaseBackups
 * @description Admin page for viewing instance backup status, starting an on demand backup
 * and setting a custom gs:// backup location.  Backups are per instance, so all databases
 * on the instance share these settings.
 * @prop {String} pageId - unique id for this page
 * @prop {String} orgName - organization name. Passed in from app state
 * @prop {String} dbName - database name. Passed in from app state
 * @prop {String} locationType - 'default' or 'custom' backup location form selection
 * @prop {String} gcsPath - custom gs:// path form value
 * @prop {Boolean} saving - true while the location is being validated/saved
 * @prop {Boolean} backingUp - true while a backup request is being sent
 * @prop {String} locationError - validation error for the location form
 */
export default class AppAdminDatabaseBackups extends Mixin(LitElement)
  .with(MainDomElement, LitCorkUtils) {

  static get properties() {
    return {
      pageId: { type: String, attribute: 'page-id' },
      orgName: { type: String },
      dbName: { type: String },
      locationType: { type: String },
      gcsPath: { type: String },
      saving: { type: Boolean },
      backingUp: { type: Boolean },
      locationError: { type: String }
    }
  }

  static get styles() {
    return styles();
  }

  constructor() {
    super();
    this.render = render.bind(this);
    this.orgName = '';
    this.dbName = '';
    this.locationType = 'default';
    this.gcsPath = '';
    this.saving = false;
    this.backingUp = false;
    this.locationError = '';

    this.dataCtl = new PageDataController(this);
    this.idGen = new IdGenerator({randomPrefix: true});

    this._injectModel('AppStateModel', 'DatabaseModel', 'InstanceModel');
  }

  /**
   * @description Callback for when the app state is updated
   * @param {Object} e - app state update event
   * @returns {Promise<void>}
   */
  async _onAppStateUpdate(e){
    if ( e.page !== this.pageId ) return;
    this.orgName = e.location?.path?.[1] || '';
    this.dbName = e.location?.path?.[2] || '';
    this.locationError = '';
    this.AppStateModel.showLoading();

    let r = await this.dataCtl.get([
      {
        request: this.DatabaseModel.isAdmin(this.orgName, this.dbName),
        ctlProp: 'isAdmin',
        errorMessage: 'You do not have permission to view this page'
      },
      {
        request: this.DatabaseModel.get(this.orgName, this.dbName),
        ctlProp: 'db',
        errorMessage: 'Unable to load database'
      }
    ], {ignoreLoading: true});
    if ( !r ) return;

    r = await this.dataCtl.get([
      {
        request: this.InstanceModel.getBackupStatus(this.orgName, this.instanceName),
        ctlProp: 'backupStatus',
        errorMessage: 'Unable to load backup status'
      }
    ], {ignoreLoading: true});
    if ( !r ) return;

    const config = this.backupConfig;
    this.locationType = config.isCustom ? 'custom' : 'default';
    this.gcsPath = config.gcsPath || '';

    this.AppStateModel.hideLoading();
  }

  /**
   * @description Instance name of the current database
   * @returns {String}
   */
  get instanceName() {
    return this.dataCtl?.db?.instance?.name || '';
  }

  /**
   * @description Backup location config from the backup status
   * @returns {Object}
   */
  get backupConfig() {
    return this.dataCtl?.backupStatus?.config || {};
  }

  /**
   * @description Backup service account email, from status or app config
   * @returns {String}
   */
  get serviceAccount() {
    return this.backupConfig.serviceAccount || window.APP_CONFIG?.backup?.serviceAccount || '';
  }

  /**
   * @description Required GCS region for custom buckets
   * @returns {String}
   */
  get region() {
    return this.backupConfig.region || window.APP_CONFIG?.backup?.region || '';
  }

  /**
   * @description True if a backup or restore is currently running
   * @returns {Boolean}
   */
  get isRunning() {
    return (this.dataCtl?.backupStatus?.running || []).length > 0;
  }

  /**
   * @description On demand backup availability for the current user
   * @returns {Object} {allowed, nextAllowedAt, rateLimited}
   */
  get userBackup() {
    return this.dataCtl?.backupStatus?.userBackup || {allowed: true};
  }

  /**
   * @description Format a date for display
   * @param {String} date - date string
   * @returns {String}
   */
  formatDate(date) {
    if ( !date ) return 'Never';
    return new Date(date).toLocaleString();
  }

  /**
   * @description Format a byte count for display
   * @param {Number} bytes
   * @returns {String}
   */
  formatBytes(bytes) {
    if ( bytes === null || bytes === undefined ) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    bytes = Number(bytes);
    while ( bytes >= 1024 && i < units.length-1 ) {
      bytes /= 1024;
      i++;
    }
    return bytes.toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
  }

  /**
   * @description Copy the backup service account email to the clipboard
   * @returns {Promise<void>}
   */
  async _onCopyServiceAccount() {
    try {
      await navigator.clipboard.writeText(this.serviceAccount);
      this.AppStateModel.showToast({text: 'Copied service account to clipboard', type: 'success'});
    } catch (e) {
      this.AppStateModel.showToast({text: 'Failed to copy service account to clipboard', type: 'error'});
    }
  }

  /**
   * @description Start an on demand backup of the instance
   * @returns {Promise<void>}
   */
  async _onBackupClick() {
    if ( this.backingUp || this.isRunning ) return;
    this.backingUp = true;
    const r = await this.InstanceModel.backup(this.orgName, this.instanceName);
    this.backingUp = false;

    if ( r.state === 'error' ) {
      this.AppStateModel.showError({
        message: r.error?.payload?.message || 'Unable to start backup',
        error: r.error
      });
      return;
    }

    this.AppStateModel.showToast({
      text: `Backup of instance ${this.instanceName} started`,
      type: 'success',
      showOnPageLoad: true
    });
    this.AppStateModel.refresh();
  }

  /**
   * @description Save the backup location form.  A custom location is validated by the
   * server (region and service account access) before it is saved.
   * @param {Event} e - submit event
   * @returns {Promise<void>}
   */
  async _onLocationSubmit(e) {
    e.preventDefault();
    if ( this.saving ) return;
    this.locationError = '';

    const custom = this.locationType === 'custom';
    if ( custom && !this.gcsPath.trim().startsWith('gs://') ) {
      this.locationError = 'The backup location must start with gs://';
      return;
    }

    this.saving = true;
    const r = custom ?
      await this.InstanceModel.setBackupLocation(this.orgName, this.instanceName, this.gcsPath.trim()) :
      await this.InstanceModel.clearBackupLocation(this.orgName, this.instanceName);
    this.saving = false;

    if ( r.state === 'error' ) {
      this.locationError = r.error?.payload?.message || r.error?.message || 'Unable to save backup location';
      return;
    }

    this.AppStateModel.showToast({
      text: custom ? 'Custom backup location saved' : 'Backups will use the PG Farm backup location',
      type: 'success',
      showOnPageLoad: true
    });
    this.AppStateModel.refresh();
  }

}

customElements.define('app-admin-database-backups', AppAdminDatabaseBackups);
