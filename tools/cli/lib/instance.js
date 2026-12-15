import fetch from 'node-fetch';
import headers from './fetch-headers.js';
import { instanceModel, config } from '../../lib/index.js'
import print from './print.js';
import organization from './organization.js';
import colors from 'colors';
import {printWarningBox, confirmYes} from './confirm.js';

const PUBLIC_USER_ACTIONS = ['status', 'enable', 'disable'];

class Instances {

  parseOrg(instName) {
    if (instName.match('/')) {
      let parts = instName.split('/');
      return {
        organization: parts[0],
        instance: parts[1]
      };
    }

    return {
      organization: null,
      instance: instName
    };
  }

  async create(opts) {
    let resp = await instanceModel.create(opts);

    print.display(resp, opts.output);
    process.exit(0);
  }

  async list(opts={}) {
    let query = {}
    if( opts.organization ) {
      query.organization = opts.organization;
    }
    if( opts.state ) {
      query.state = opts.state;
    }
    if( opts.limit ) {
      query.limit = opts.limit;
    }
    if( opts.offset ) {
      query.offset = opts.offset;
    }

    let resp = await instanceModel.list(query);
    print.display(resp, opts.output, print.instances);
    process.exit(0);
  }

  async get(name, opts={}) {
    let { organization, instance } = this.parseOrg(name);
    let resp = await instanceModel.get(organization, instance);

    print.display(resp, opts.output, print.instance);
    process.exit(0);
  }

  async addUser(name, user, opts={}) {
    let { organization, instance } = this.parseOrg(name);

    let resp = await instanceModel.addUser(organization, instance, user, opts);

    print.display(resp, opts.output);
    process.exit(0);
  }

  async updateUser(name, user, opts={}) {
    let { organization, instance } = this.parseOrg(name);

    let resp = await instanceModel.updateUser(organization, instance, user, opts);

    print.display(resp, opts.output);
    process.exit(0);
  }

  async deleteUser(name, user, opts={}) {
    let { organization, instance } = this.parseOrg(name);

    let resp = await instanceModel.deleteUser(organization, instance, user);

    print.display(resp, opts.output);
    process.exit(0);
  }

  /**
   * @method publicUser
   * @description Show status of, enable or disable (remove) the instance public user.
   * Disabling always prints the public user's current table/view permissions first
   * and asks for confirmation unless --yes is provided.  --dry-run prints the summary
   * and planned steps without making changes.
   *
   * @param {String} action status, enable or disable
   * @param {String} name org/instance name
   * @param {Object} opts
   * @param {Boolean} opts.dryRun optional.  do not make changes
   * @param {Boolean} opts.yes optional.  skip confirmation prompt
   * @param {String} opts.output optional.  output format
   */
  async publicUser(action, name, opts={}) {
    if( !PUBLIC_USER_ACTIONS.includes(action) ) {
      console.error(`Invalid action: ${action}. Must be one of: ${PUBLIC_USER_ACTIONS.join(', ')}`);
      process.exit(1);
    }

    let { organization, instance } = this.parseOrg(name);
    let textOutput = !opts.output;

    // status
    if( action === 'status' ) {
      let resp = await instanceModel.getPublicUser(organization, instance);
      print.display(resp, opts.output, print.publicUserSummary);
      process.exit(resp.error ? 1 : 0);
    }

    let enable = (action === 'enable');
    let setFn = (dryRun) => enable ?
      instanceModel.enablePublicUser(organization, instance, {dryRun}) :
      instanceModel.disablePublicUser(organization, instance, {dryRun});

    // always fetch the dry run first so we can show what will change
    let plan = await setFn(true);
    if( plan.error ) {
      print.display(plan, opts.output);
      process.exit(1);
    }

    if( opts.dryRun ) {
      if( textOutput ) {
        this._printPublicUserPlan(enable, plan.payload);
        console.log(colors.cyan('Dry run, no changes made.'));
      } else {
        print.display(plan, opts.output);
      }
      process.exit(0);
    }

    if( textOutput ) {
      this._printPublicUserPlan(enable, plan.payload);
    }

    if( !opts.yes ) {
      let confirmed = await confirmYes(enable ?
        'Type "yes" to enable the public user, anything else to cancel:' :
        'Type "yes" to disable and remove the public user and its permissions, anything else to cancel:'
      );
      if( !confirmed ) {
        console.log(colors.yellow('Cancelled, no changes made.'));
        process.exit(1);
      }
    }

    let resp = await setFn(false);
    if( resp.error ) {
      print.display(resp, opts.output);
      process.exit(1);
    }

    let result = resp.payload;
    if( textOutput ) {
      print.publicUserSteps(result.steps, 'Completed');
      if( result.errors?.length ) {
        console.log(colors.red('Errors:'));
        result.errors.forEach(e => console.log(colors.red(`  ${e.database ? e.database+' ' : ''}${e.step}: ${e.message}`)));
      }
      console.log(`Public user is now ${result.enabled ? colors.green('ENABLED') : colors.yellow('DISABLED')}`);
    } else {
      print.display(resp, opts.output);
    }

    process.exit(result.errors?.length ? 1 : 0);
  }

  /**
   * @method _printPublicUserPlan
   * @description Print the warning and planned steps for a public user enable/disable
   *
   * @param {Boolean} enable true if enabling
   * @param {Object} plan dry run result from the api
   */
  _printPublicUserPlan(enable, plan) {
    if( enable ) {
      if( plan.alreadyEnabled ) {
        console.log(colors.yellow('The public user is already enabled for this instance. Enabling again will refresh the role and api grants.'));
      }
      printWarningBox('PUBLIC ACCESS', [
        `Enabling the public user allows ANYONE to connect to every database on instance ${plan.instance} `+
        'using the shared, publicly documented public user credentials, and enables anonymous PostgREST API access.',
        '',
        'The public user will only have access to the api schema. Table permissions removed by a previous disable are NOT restored.'
      ]);
      print.publicUserSteps(plan.steps, 'Planned steps');
      console.log();
      return;
    }

    let summary = plan.summary || {};
    if( !summary.enabled ) {
      console.log(colors.yellow('The public user is already disabled for this instance. Disabling again will clean up any remaining postgres role.'));
    }
    let c = summary.counts || {read: 0, write: 0};
    printWarningBox('WARNING - REMOVES PERMISSIONS', [
      `Disabling (removing) the public user on instance ${plan.instance} will remove ALL of its permissions `+
      `in every database on the instance, including ${c.write} table/view(s) with WRITE and ${c.read} with READ access listed below.`,
      '',
      'Anyone connecting with the public user, anonymous PostgREST API access and database links (FDW) that use it will stop working.',
      '',
      'Re-enabling the public user will NOT restore these permissions.'
    ]);
    print.publicUserSummary(summary);
    console.log();
    print.publicUserSteps(plan.steps, 'Planned steps');
    console.log();
  }

  async stop(name, opts={}) {
    let { organization, instance } = this.parseOrg(name);

    let resp = await instanceModel.stop(organization, instance);
    print.display(resp, opts.output);
    process.exit(0);
  }

  async start(name, opts={}) {
    let { organization, instance } = this.parseOrg(name);

    let resp = await instanceModel.start(organization, instance, opts);

    print.display(resp, opts.output);
    process.exit(0);
  }

  async restart(name, opts) {
    let { organization, instance } = this.parseOrg(name);
    let resp = await instanceModel.restart(organization, instance);

    print.display(resp, opts.output);
    process.exit(0);
  }

  async updatePriority(name, priority, opts) {
    let { organization, instance } = this.parseOrg(name);
    let resp = await instanceModel.updatePriority(organization, instance, priority, opts.apply);

    print.display(resp, opts.output);
    process.exit(0);
  }

  /**
   * @method backup
   * @description Start a backup of an instance, optionally waiting for it to complete
   *
   * @param {String} name org/instance name
   * @param {Object} opts
   * @param {Boolean} opts.wait wait for the backup to complete
   * @param {String} opts.output output format
   *
   * @returns {Promise<void>}
   */
  async backup(name, opts={}) {
    let { organization, instance } = this.parseOrg(name);
    let resp = await instanceModel.backup(organization, instance);
    if( resp.error ) {
      print.display(resp, opts.output);
      process.exit(1);
    }

    if( !opts.wait ) {
      if( !opts.output ) {
        console.log(`Started backup of ${name} to ${resp.payload.location}`);
        console.log(`Run 'pgfarm instance backup-status ${name}' to check progress`);
      } else {
        print.display(resp, opts.output);
      }
      process.exit(0);
    }

    let record = await this._waitForBackupRecord(organization, instance, resp.payload.backupId, opts);
    print.display(record, opts.output, print.backupRecord);
    process.exit(record.status === 'FAILED' ? 1 : 0);
  }

  /**
   * @method backupStatus
   * @description Print the backup status for an instance
   *
   * @param {String} name org/instance name
   * @param {Object} opts
   * @param {String} opts.output output format
   *
   * @returns {Promise<void>}
   */
  async backupStatus(name, opts={}) {
    let { organization, instance } = this.parseOrg(name);
    let resp = await instanceModel.getBackupStatus(organization, instance);
    print.display(resp, opts.output, print.backupStatus);
    process.exit(resp.error ? 1 : 0);
  }

  /**
   * @method backupLocation
   * @description Show, set or clear the custom gs:// backup location for an instance
   *
   * @param {String} name org/instance name
   * @param {String} gsPath gs:// path to set
   * @param {Object} opts
   * @param {Boolean} opts.clear revert to the PG Farm backup location
   * @param {Boolean} opts.test test access to gsPath (or the saved custom location) without saving
   * @param {String} opts.output output format
   *
   * @returns {Promise<void>}
   */
  async backupLocation(name, gsPath, opts={}) {
    let { organization, instance } = this.parseOrg(name);

    let resp;
    if( opts.test ) {
      if( !opts.output ) console.log(`Testing ${gsPath || 'the saved backup location'}...`);
      resp = await instanceModel.testBackupLocation(organization, instance, gsPath);
      print.display(resp, opts.output, print.backupLocationTest);
      process.exit(resp.error ? 1 : 0);
    }

    if( opts.clear ) {
      resp = await instanceModel.clearBackupLocation(organization, instance);
    } else if( gsPath ) {
      if( !opts.output ) console.log(`Validating ${gsPath}...`);
      resp = await instanceModel.setBackupLocation(organization, instance, gsPath);
    } else {
      resp = await instanceModel.getBackupStatus(organization, instance);
      if( !resp.error ) resp = {payload: resp.payload.config};
    }

    print.display(resp, opts.output, print.backupConfig);
    process.exit(resp.error ? 1 : 0);
  }

  /**
   * @method archive
   * @description Archive an instance
   *
   * @param {String} name org/instance name
   * @param {Object} opts
   * @param {Boolean} opts.wait wait for the archive to complete
   * @param {String} opts.output output format
   *
   * @returns {Promise<void>}
   */
  async archive(name, opts={}) {
    let { organization, instance } = this.parseOrg(name);
    let resp = await instanceModel.archive(organization, instance);
    if( resp.error || !opts.wait ) {
      print.display(resp, opts.output, print.backupRecord);
      process.exit(resp.error ? 1 : 0);
    }

    let record = await this._waitForBackupRecord(organization, instance, resp.payload.backupId, opts);

    // the archive record completes before the instance is stopped
    if( record.status === 'COMPLETED' ) {
      await this._waitForInstanceState(organization, instance, ['ARCHIVE'], opts);
    }

    print.display(record, opts.output, print.backupRecord);
    process.exit(record.status === 'FAILED' ? 1 : 0);
  }

  /**
   * @method restore
   * @description Restore an instance from a backup after confirmation
   *
   * @param {String} name org/instance name
   * @param {Object} opts
   * @param {String} opts.period YYYY-MM backup period
   * @param {String} opts.location full gs:// backup folder
   * @param {String} opts.diskSize work disk size
   * @param {Boolean} opts.wait wait for the restore to complete
   * @param {Boolean} opts.yes skip confirmation
   * @param {String} opts.output output format
   *
   * @returns {Promise<void>}
   */
  async restore(name, opts={}) {
    let { organization, instance } = this.parseOrg(name);

    let source = opts.location || (opts.period ? `period ${opts.period}` : 'the last successful backup');
    if( !opts.yes ) {
      printWarningBox('RESTORE INSTANCE', [
        `Restoring ${name} from ${source}.`,
        '',
        'All databases on the instance will be dropped and recreated from the backup. '+
        'Any changes made since the backup will be lost. The instance will be unavailable during the restore.'
      ]);
      let confirmed = await confirmYes('Type "yes" to restore the instance, anything else to cancel:');
      if( !confirmed ) {
        console.log(colors.yellow('Cancelled, no changes made.'));
        process.exit(1);
      }
    }

    let resp = await instanceModel.restore(organization, instance, {
      period : opts.period,
      location : opts.location,
      diskSize : opts.diskSize
    });
    if( resp.error || !opts.wait ) {
      print.display(resp, opts.output, print.backupRecord);
      process.exit(resp.error ? 1 : 0);
    }

    let record = await this._waitForBackupRecord(organization, instance, resp.payload.backupId, opts);
    print.display(record, opts.output, print.backupRecord);
    process.exit(record.status === 'FAILED' ? 1 : 0);
  }

  /**
   * @method _waitForBackupRecord
   * @description poll the backup status until a backup/restore record is no longer RUNNING
   *
   * @param {String} organization organization name
   * @param {String} instance instance name
   * @param {String} backupId backup record id
   * @param {Object} opts
   * @param {String} opts.output output format.  progress is only printed for text output
   *
   * @returns {Promise<Object>} final record
   */
  async _waitForBackupRecord(organization, instance, backupId, opts={}) {
    let start = Date.now();
    while( true ) {
      await new Promise(resolve => setTimeout(resolve, 10000));
      let resp = await instanceModel.getBackupStatus(organization, instance);
      if( resp.error ) continue;

      let record = (resp.payload.history || []).find(r => r.backupId === backupId);
      if( record && record.status !== 'RUNNING' ) {
        return record;
      }
      if( !opts.output ) {
        let mins = Math.round((Date.now() - start) / 60000);
        process.stdout.write(`\rWaiting... ${mins} min`);
      }
    }
  }

  /**
   * @method _waitForInstanceState
   * @description poll the instance until it is in one of the given states
   *
   * @param {String} organization organization name
   * @param {String} instance instance name
   * @param {Array<String>} states states to wait for
   * @param {Object} opts
   * @param {Number} opts.timeout max time to wait in ms.  Default 5 minutes
   *
   * @returns {Promise<String>} final state, or the last seen state on timeout
   */
  async _waitForInstanceState(organization, instance, states, opts={}) {
    let timeout = opts.timeout || 5 * 60 * 1000;
    let start = Date.now();
    let state;
    while( Date.now() - start < timeout ) {
      // get() is cached in the store, clear it so each poll hits the api
      instanceModel.store.data.get.purge();
      let resp = await instanceModel.get(organization, instance);
      if( !resp.error ) {
        state = resp.payload.state;
        if( states.includes(state) ) return state;
      }
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    return state;
  }

  async resize(instance, size) {
    instance = formatInstName(instance);

    let params = new URLSearchParams({size});

    let resp = await fetch(`${config.host}/api/instance/${instance}/resize?${params}`, {
      method: 'POST',
      headers: headers()
    });

    if( resp.status !== 200 ) {
      console.error(resp.status, 'Unable to resize instance', await resp.text());
      return;
    }

    console.log(`Started instance resize: ${instance}`);
    console.log(resp.body);
  }

  async syncUsers(name, opts) {
    let { organization, instance } = this.parseOrg(name);
    let resp = await instanceModel.syncUsers(organization, instance, opts);

    print.display(resp, opts.output);
    process.exit(resp.error ? 1 : 0);
  }

}

function formatInstName(name) {
  if( !name.match(/\//) ) {
    name = '_/'+name;
  }
  if( !name.match(/\/inst-/) ) {
    name = name.split('/').join('/inst-');
  }
  return name;
}

const instance = new Instances();
export default instance;