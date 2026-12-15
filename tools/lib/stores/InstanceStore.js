import {BaseStore, LruStore} from '@ucd-lib/cork-app-utils';
import payloadUtils from '../payload.js';

class InstanceStore extends BaseStore {

  constructor() {
    super();

    this.data = {
      create : new LruStore({name: 'instance.create'}),
      list : new LruStore({name: 'instance.list'}),
      get : new LruStore({name: 'instance.get'}),
      addUser : new LruStore({name: 'instance.addUser'}),
      start : new LruStore({name: 'instance.start'}),
      stop : new LruStore({name: 'instance.stop'}),
      restart : new LruStore({name: 'instance.restart'}),
      priority : new LruStore({name: 'instance.priority'}),
      backup : new LruStore({name: 'instance.backup'}),
      archive : new LruStore({name: 'instance.archive'}),
      restore : new LruStore({name: 'instance.restore'}),
      backupStatus : new LruStore({name: 'instance.backupStatus'}),
      backupConfig : new LruStore({name: 'instance.backupConfig'}),
      resize : new LruStore({name: 'instance.resize'}),
      actions : new LruStore({name: 'instance.actions'}),
      syncUsers : new LruStore({name: 'instance.syncUsers'}),
      publicUser : new LruStore({name: 'instance.publicUser'}),
      publicUserActions : new LruStore({name: 'instance.publicUserActions'}),
    };

    this.events = {
      INSTANCE_CREATE_UPDATE : 'instance-create-update',
      INSTANCE_LIST_UPDATE : 'instance-list-update',
      INSTANCE_GET_UPDATE : 'instance-get-update',
      INSTANCE_ADD_USER_UPDATE : 'instance-add-user-update',
      INSTANCE_UPDATE_USER_UPDATE : 'instance-update-user-update',
      INSTANCE_DELETE_USER_UPDATE : 'instance-delete-user-update',
      INSTANCE_START_UPDATE : 'instance-start-update',
      INSTANCE_STOP_UPDATE : 'instance-stop-update',
      INSTANCE_RESTART_UPDATE : 'instance-restart-update',
      INSTANCE_BACKUP_UPDATE : 'instance-backup-update',
      INSTANCE_ARCHIVE_UPDATE : 'instance-archive-update',
      INSTANCE_RESTORE_UPDATE : 'instance-restore-update',
      INSTANCE_BACKUP_STATUS_UPDATE : 'instance-backup-status-update',
      INSTANCE_BACKUP_CONFIG_UPDATE : 'instance-backup-config-update',
      INSTANCE_RESIZE_UPDATE : 'instance-resize-update',
      INSTANCE_PRIORITY_UPDATE : 'instance-priority-update',
      INSTANCE_SYNC_USERS_UPDATE : 'instance-sync-users-update',
      INSTANCE_PUBLIC_USER_UPDATE : 'instance-public-user-update',
      INSTANCE_PUBLIC_USER_ACTION_UPDATE : 'instance-public-user-action-update',
    };
  }

  onCreateUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.create,
      this.events.INSTANCE_CREATE_UPDATE
    );
  }

  onListUpdate(payload) {
    this._set(
      payload,
      this.data.list,
      this.events.INSTANCE_LIST_UPDATE
    );
  }

  onGetUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.get,
      this.events.INSTANCE_GET_UPDATE
    );
  }

  onUserAddUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.addUser,
      this.events.INSTANCE_ADD_USER_UPDATE
    );
  }

  onUserUpdateUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.actions,
      this.events.INSTANCE_UPDATE_USER_UPDATE
    );
  }

  onUserDeleteUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.actions,
      this.events.INSTANCE_DELETE_USER_UPDATE
    );
  }

  onStartUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.start,
      this.events.INSTANCE_START_UPDATE
    );
  }

  onStopUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.stop,
      this.events.INSTANCE_STOP_UPDATE
    );
  }

  onRestartUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.restart,
      this.events.INSTANCE_RESTART_UPDATE
    );
  }

  onPriorityUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.priority,
      this.events.INSTANCE_PRIORITY_UPDATE
    );
  }

  onBackupUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.backup,
      this.events.INSTANCE_BACKUP_UPDATE
    );
  }

  onArchiveUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.archive,
      this.events.INSTANCE_ARCHIVE_UPDATE
    );
  }

  onRestoreUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.restore,
      this.events.INSTANCE_RESTORE_UPDATE
    );
  }

  onBackupStatusUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.backupStatus,
      this.events.INSTANCE_BACKUP_STATUS_UPDATE
    );
  }

  onBackupConfigUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.backupConfig,
      this.events.INSTANCE_BACKUP_CONFIG_UPDATE
    );
  }

  onResizeUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.resize,
      this.events.INSTANCE_RESIZE_UPDATE
    );
  }

  onSyncUsersUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.syncUsers,
      this.events.INSTANCE_SYNC_USERS_UPDATE
    );
  }

  onPublicUserUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.publicUser,
      this.events.INSTANCE_PUBLIC_USER_UPDATE
    );
  }

  onPublicUserActionUpdate(ido, payload) {
    this._set(
      payloadUtils.generate(ido, payload),
      this.data.publicUserActions,
      this.events.INSTANCE_PUBLIC_USER_ACTION_UPDATE
    );
  }

  _set(payload, store, event) {
    store.set(payload.id, payload);
    this.emit(event, payload);
  }

}

const store = new InstanceStore();
export default store;