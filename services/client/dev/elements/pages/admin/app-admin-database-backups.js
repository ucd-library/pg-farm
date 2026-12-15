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
 * @prop {Boolean} testing - true while a custom location access test is running
 * @prop {Object} testResult - result of the last access test {ok, gcsPath, checks} or {ok: false, message}
 * @prop {Number} now - current time, updated while polling so the elapsed time re-renders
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
      locationError: { type: String },
      testing: { type: Boolean },
      testResult: { type: Object },
      now: { type: Number }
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
    this.testing = false;
    this.testResult = null;
    this.now = Date.now();

    this.pollInterval = 5000;
    this._pollTimer = null;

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
    if ( e.page !== this.pageId ) {
      this._stopPolling();
      return;
    }
    this._stopPolling();
    this.orgName = e.location?.path?.[1] || '';
    this.dbName = e.location?.path?.[2] || '';
    this.locationError = '';
    this.testResult = null;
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

    if ( this.isRunning ) this._startPolling();
  }

  /**
   * @description Stop polling when the element is removed from the page
   * @returns {void}
   */
  disconnectedCallback() {
    super.disconnectedCallback();
    this._stopPolling();
  }

  /**
   * @description Poll the backup status while a backup or restore is running so the page
   * updates when it finishes, without a page refresh
   * @returns {void}
   */
  _startPolling() {
    if ( this._pollTimer ) return;
    this._pollTimer = setInterval(() => this._poll(), this.pollInterval);
  }

  /**
   * @description Stop polling the backup status
   * @returns {void}
   */
  _stopPolling() {
    if ( !this._pollTimer ) return;
    clearInterval(this._pollTimer);
    this._pollTimer = null;
  }

  /**
   * @description Fetch the backup status.  When the running backup/restore finishes, stop
   * polling and show a toast with the result.
   * @returns {Promise<void>}
   */
  async _poll() {
    this.now = Date.now();
    const running = this.dataCtl?.backupStatus?.running?.[0];
    const r = await this.InstanceModel.getBackupStatus(this.orgName, this.instanceName);
    if ( !this._pollTimer || r.state !== 'loaded' ) return;

    this.dataCtl.backupStatus = r.payload;
    this.requestUpdate();
    if ( this.isRunning ) return;

    this._stopPolling();
    if ( !running ) return;

    const record = (r.payload.history || []).find(h => h.backupId === running.backupId);
    const type = (running.type || 'backup').toLowerCase();
    if ( !record ) return;
    if ( record.status === 'COMPLETED' ) {
      this.AppStateModel.showToast({text: `The ${type} of instance ${this.instanceName} completed`, type: 'success'});
    } else {
      this.AppStateModel.showToast({
        text: `The ${type} of instance ${this.instanceName} ${record.status.toLowerCase()}${record.message ? ': '+record.message : ''}`,
        type: 'error'
      });
    }
  }

  /**
   * @description Time since a date, ex: '3 min'
   * @param {String} date - date string
   * @returns {String}
   */
  formatElapsed(date) {
    if ( !date ) return '';
    const secs = Math.max(0, Math.round((this.now - new Date(date).getTime()) / 1000));
    if ( secs < 60 ) return `${secs} sec`;
    return `${Math.floor(secs / 60)} min`;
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
      text: `Backup of instance ${this.instanceName} started. This page will update when it finishes.`,
      type: 'success'
    });

    // show the running backup right away, then poll until it finishes
    this.dataCtl.backupStatus = {
      ...this.dataCtl.backupStatus,
      running: [r.payload]
    };
    this.now = Date.now();
    this.requestUpdate();
    this._startPolling();
  }

  /**
   * @description Test that PG Farm can use a custom backup location, without saving it.
   * Tests the path in the form, or the saved custom location.
   * @param {Object} opts
   * @param {Boolean} opts.saved - test the saved custom location instead of the form value
   * @returns {Promise<void>}
   */
  async _onTestAccessClick(opts={}) {
    if ( this.testing ) return;
    this.locationError = '';
    this.testResult = null;

    const gcsPath = opts.saved ? this.backupConfig.gcsPath : this.gcsPath.trim();
    if ( !gcsPath || !gcsPath.startsWith('gs://') ) {
      this.locationError = 'The backup location must start with gs://';
      return;
    }

    this.testing = true;
    const r = await this.InstanceModel.testBackupLocation(this.orgName, this.instanceName, gcsPath);
    this.testing = false;

    if ( r.state === 'error' ) {
      this.testResult = {
        ok: false,
        gcsPath,
        message: r.error?.payload?.message || r.error?.message || 'Unable to test backup location'
      };
      return;
    }
    this.testResult = r.payload;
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
