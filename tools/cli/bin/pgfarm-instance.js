import {Command, Option} from 'commander';
import instance from '../lib/instance.js';
import {wrapAllCmds} from '../lib/global-opts.js';
import print from '../lib/print.js';
import {isAdmin} from '../lib/config.js';

const program = new Command();

program.command('list')
  .description('List all postgres instances')
  .option('-g, --organization <name>', 'Filter by organization')
  .option('-s, --state <state>', 'Filter by instance state')
  .option('-l, --limit <limit>', 'Limit the number of results. Default is 10')
  .option('-f, --offset <offset>', 'Offset the results. Default is 0')
  .action((opts) => {
    instance.list(opts);
  });

program.command('get <org/instance>')
  .description('Get details for a postgres instance')
  .action((instanceName, opts) => {
    instance.get(instanceName, opts);
  });

program.command('add-user <org/instance> <user>')
  .description('Add a user to an database '+print.dbAdminOnlyMsg())
  .option('-a, --admin', 'Grant admin privileges to the user')
  .action((instanceName, user, opts) => {
    instance.addUser(instanceName, user, opts);
  });

program.command('update-user <org/instance> <user>')
  .description('Update user type '+print.dbAdminOnlyMsg())
  .addOption(new Option('-t, --type <type>', 'User type').choices(['USER', 'ADMIN']))
  .action((instanceName, user, opts) => {
    instance.updateUser(instanceName, user, opts);
  });

program.command('delete-user <org/instance> <user>')
  .description('Remove user from all databases on instance '+print.dbAdminOnlyMsg())
  .action((instanceName, user, opts) => {
    instance.deleteUser(instanceName, user, opts);
  });

program.command('public-user <action> <org/instance>')
  .description('Show status of, enable or disable (remove) the instance public user. '+
    'Action: status, enable or disable. Disabling removes all public user permissions '+print.dbAdminOnlyMsg())
  .option('--dry-run', 'Show the public user permissions and planned changes without making any changes')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .action((action, instanceName, opts) => {
    instance.publicUser(action, instanceName, opts);
  });

program.command('start <org/instance>')
  .description('Manually start an postgres instance '+print.dbAdminOnlyMsg())
  .option('-f, --force', 'Force start the instance. This will reapply k8s config.')
  .action((instanceName, opts, cmd) => {
    instance.start(instanceName, cmd.optsWithGlobals());
  });

program.command('restart <org/instance>')
  .description('Manually restart an postgres instance '+print.dbAdminOnlyMsg())
  .action((instanceName, opts) => {
    instance.restart(instanceName, opts);
  });

program.command('stop <org/instance>')
  .description('Manually stop an postgres instance '+print.dbAdminOnlyMsg())
  .action((instanceName, opts) => {
    instance.stop(instanceName, opts);
  });

program.command('backup <org/instance>')
  .description('Backup all databases on a postgres instance. Instance admins are limited to one '+
    'on demand backup per day '+print.dbAdminOnlyMsg())
  .option('-w, --wait', 'Wait for the backup to complete')
  .action((instanceName, opts, cmd) => {
    instance.backup(instanceName, cmd.optsWithGlobals());
  });

program.command('backup-status <org/instance>')
  .description('Show backup location, last backup and recent backup history '+print.dbAdminOnlyMsg())
  .action((instanceName, opts, cmd) => {
    instance.backupStatus(instanceName, cmd.optsWithGlobals());
  });

program.command('backup-location <org/instance> [gsPath]')
  .description('Show or set a custom gs:// backup location (bucket must be in the PG Farm region and '+
    'grant the PG Farm backup service account access). See /docs/database-backups '+print.dbAdminOnlyMsg())
  .option('-c, --clear', 'Revert to the PG Farm backup location')
  .option('-t, --test', 'Test that PG Farm can write to, read from and delete from gsPath (or the saved custom location) without saving it')
  .action((instanceName, gsPath, opts, cmd) => {
    instance.backupLocation(instanceName, gsPath, cmd.optsWithGlobals());
  });

// System admin commands
if( isAdmin() ) {
  program.command('create')
    .description('Create a new postgres instance')
    .requiredOption('-n, --name <name>', 'Instance name')
    .requiredOption('-g, --organization <name>', 'Instance organization name')
    .option('-a, --availability <availability>', 'Availability of the instance (ALWAYS, HIGH, MEDIUM, LOW)')
    .action(options => {
      instance.create(options);
    });

  program.command('archive <org/instance>')
    .description('Archive postgres instance.  Backs up to the instance archive folder then stops the instance')
    .option('-w, --wait', 'Wait for the archive to complete')
    .action((instanceName, opts, cmd) => {
      instance.archive(instanceName, cmd.optsWithGlobals());
    });

  program.command('restore <org/instance>')
    .description('Restore postgres instance from a backup.  Defaults to the last successful backup. '+
      'All databases on the instance are overwritten')
    .option('-p, --period <period>', 'Backup period to restore, YYYY-MM (or archive) in the current backup location')
    .option('-l, --location <gsUrl>', 'Full gs:// backup folder to restore from, overrides --period')
    .option('-d, --disk-size <size>', 'Size of the restore work disk, ex: 50Gi.  Default is based on the backup size')
    .option('-w, --wait', 'Wait for the restore to complete')
    .option('-y, --yes', 'Skip the confirmation prompt')
    .action((instanceName, opts, cmd) => {
      instance.restore(instanceName, cmd.optsWithGlobals());
    });

  program.command('resize <org/instance> <size>')
    .description('Increase size postgres volume.  Size in GB')
    .action((instanceName, size) => {
      instance.resize(instanceName, size);
    });

  program.command('priority <org/instance> <priority>')
    .description('Increase priority of postgres instance')
    .option('-a, --apply', 'Apply the priority change to k8s (recommended)')
    .action((instanceName, priority, opts) => {
      instance.updatePriority(instanceName, priority, opts);
    });

  program.command('sync-users <org/instance>')
    .description('Apply the PG Farm user passwords to the instance (PG Farm admins only)')
    .option('-r, --rotate-passwords', 'Generate new passwords for all users except the public user.  Restarts PostgREST.')
    .option('-h, --hard-reset', 'Always restart PostgREST after the sync')
    .action((instanceName, opts) => {
      instance.syncUsers(instanceName, opts);
    });
}

wrapAllCmds(program);
program.parse(process.argv);