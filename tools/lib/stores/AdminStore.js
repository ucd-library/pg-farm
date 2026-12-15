import {BaseStore, LruStore} from '@ucd-lib/cork-app-utils';
import payloadUtils from '../payload.js';

class AdminStore extends BaseStore {

  constructor() {
    super();

    this.data = {
      actions : new LruStore({name: 'admin.actions'})
    };
    this.events = {
      CONNECTIONS_UPDATE : 'admin-connections-update',
      CONNECTION_LOG_UPDATE : 'admin-connection-log-update',
      UCD_IAM_PROFILE_UPDATE : 'admin-ucd-iam-profile-update',
      PUBLIC_USER_REPORT_UPDATE : 'admin-public-user-report-update',
      BACKUP_REPORT_UPDATE : 'admin-backup-report-update',
      BACKUP_RUN_UPDATE : 'admin-backup-run-update',
      PASSWORD_ROTATION_REPORT_UPDATE : 'admin-password-rotation-report-update',
      PASSWORD_ROTATION_RUN_UPDATE : 'admin-password-rotation-run-update'
    };
  }

  onPublicUserReportUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.actions,
      this.events.PUBLIC_USER_REPORT_UPDATE
    );
  }

  onBackupReportUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.actions,
      this.events.BACKUP_REPORT_UPDATE
    );
  }

  onBackupRunUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.actions,
      this.events.BACKUP_RUN_UPDATE
    );
  }

  onPasswordRotationReportUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.actions,
      this.events.PASSWORD_ROTATION_REPORT_UPDATE
    );
  }

  onPasswordRotationRunUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.actions,
      this.events.PASSWORD_ROTATION_RUN_UPDATE
    );
  }

  onConnectionsUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.actions,
      this.events.CONNECTIONS_UPDATE
    );
  }

  onConnectionLogUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.actions,
      this.events.CONNECTION_LOG_UPDATE
    );
  }

  onSleepUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.actions,
      this.events.CONNECTION_LOG_UPDATE
    );
  }

  onUcdIamProfileUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.actions,
      this.events.UCD_IAM_PROFILE_UPDATE
    );
  }

  _set(payload, store, event) {
    store.set(payload.id, payload);
    this.emit(event, payload);
  }

}

const store = new AdminStore();
export default store;
