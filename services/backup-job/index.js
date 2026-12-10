#! /usr/bin/env node
/**
 * PG Farm backup job runner.  Runs inside the throw away backup/restore k8s job pod
 * (BASE_IMAGE) and moves dump files between the job's ephemeral /work disk and GCS.
 *
 * This script is intentionally standalone (does not import lib/config.js or lib/logger.js)
 * so it can run without any of the admin service environment.
 *
 * Commands:
 *  - upload: upload dump files to a staging folder, write backup.json, then swap the
 *    staging folder into the backup period folder (overwriting the existing period backup)
 *    and optionally prune old period folders.
 *  - download: download a backup period folder to the work dir and write databases.txt
 */
import { Command } from 'commander';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';

const BACKUP_METADATA_FILE = 'backup.json';
const ROLES_FILE = 'roles.sql';
const BACKUP_EXT = '.backup';
const PERIOD_REGEX = /^\d{4}-\d{2}$/;

/**
 * @function log
 * @description simple json line logger, k8s/gke friendly
 *
 * @param {String} level log level
 * @param {String} message log message
 * @param {Object} data optional additional data
 *
 * @returns {void}
 */
function log(level, message, data={}) {
  console.log(JSON.stringify({level, message, time: new Date().toISOString(), ...data}));
}

/**
 * @function run
 * @description run a command without a shell (args are passed directly so user supplied
 * bucket paths can not be used for shell injection).
 *
 * @param {String} cmd command to run
 * @param {Array<String>} args command arguments
 * @param {Object} opts
 * @param {Boolean} opts.allowFail resolve with the result instead of rejecting on non-zero exit
 *
 * @returns {Promise<Object>} {code, stdout, stderr}
 */
function run(cmd, args=[], opts={}) {
  return new Promise((resolve, reject) => {
    let proc = spawn(cmd, args);
    let stdout = '', stderr = '';
    proc.stdout.on('data', d => stdout += d.toString());
    proc.stderr.on('data', d => stderr += d.toString());
    proc.on('error', reject);
    proc.on('close', code => {
      let result = {code, stdout, stderr};
      if( code !== 0 && !opts.allowFail ) {
        let err = new Error(`${cmd} ${args.join(' ')} failed (${code}): ${stderr.trim()}`);
        err.result = result;
        return reject(err);
      }
      resolve(result);
    });
  });
}

/**
 * @function gcloud
 * @description run a gcloud storage command
 *
 * @param {Array<String>} args arguments after 'gcloud storage'
 * @param {Object} opts see run()
 *
 * @returns {Promise<Object>} {code, stdout, stderr}
 */
function gcloud(args, opts={}) {
  return run('gcloud', ['storage', ...args, '--quiet'], opts);
}

/**
 * @function auth
 * @description if a key file is provided (local dev), activate it. On GKE the job runs
 * as the backup google service account via workload identity and nothing is required.
 *
 * @returns {Promise<void>}
 */
async function auth() {
  let keyFile = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if( !keyFile ) return;
  try {
    await fs.access(keyFile);
  } catch(e) {
    return;
  }
  log('info', 'Activating service account key file', {keyFile});
  await run('gcloud', ['auth', 'login', '--quiet', '--cred-file='+keyFile]);
}

/**
 * @function cleanLocation
 * @description remove trailing slashes from a gs:// url
 *
 * @param {String} location gs:// url
 *
 * @returns {String}
 */
function cleanLocation(location) {
  if( !location || !location.startsWith('gs://') ) {
    throw new Error('Invalid gs:// location: '+location);
  }
  return location.replace(/\/+$/, '');
}

/**
 * @function listObjects
 * @description list all live objects under a gs:// prefix (recursive).  Returned urls
 * never include a #generation suffix.
 *
 * @param {String} prefix gs:// folder url, no trailing slash
 *
 * @returns {Promise<Array<Object>>} [{url, name, size, crc32c}]
 */
async function listObjects(prefix) {
  let resp = await gcloud(['objects', 'list', prefix+'/**', '--format=json'], {allowFail: true});
  if( resp.code !== 0 ) {
    // no matches is reported as an error
    if( resp.stderr.match(/matched no objects|One or more URLs matched no objects|not found/i) ) {
      return [];
    }
    throw new Error('Failed to list objects '+prefix+': '+resp.stderr);
  }

  let items = JSON.parse(resp.stdout || '[]');
  return items.map(item => {
    // gcloud's storage_url includes a #<generation> suffix (ex: gs://b/o#1774383296088938).
    // Build the url from bucket + name so names match local files and rm/mv act on the
    // live object, not a specific generation.
    let url = (item.bucket && item.name) ?
      `gs://${item.bucket}/${item.name}` :
      String(item.storage_url || item.url || '').replace(/#\d+$/, '');
    return {
      url,
      name : url.replace(prefix+'/', ''),
      size : Number(item.size || 0),
      crc32c : item.crc32c_hash || item.crc32cHash || item.crc32c || null
    };
  });
}

/**
 * @function getLocalFiles
 * @description get the dump files in the work directory
 *
 * @param {String} dir work directory
 *
 * @returns {Promise<Array<Object>>} [{file, path, size, database}]
 */
async function getLocalFiles(dir) {
  let entries = await fs.readdir(dir, {withFileTypes: true});
  let files = [];
  for( let entry of entries ) {
    if( !entry.isFile() ) continue;
    let name = entry.name;
    if( name !== ROLES_FILE && !name.endsWith(BACKUP_EXT) ) continue;

    let filePath = path.join(dir, name);
    let stat = await fs.stat(filePath);
    files.push({
      file : name,
      path : filePath,
      size : stat.size,
      database : name.endsWith(BACKUP_EXT) ? name.slice(0, -BACKUP_EXT.length) : null
    });
  }
  return files;
}

/**
 * @function upload
 * @description upload dump files to <location>/.staging-<backupId>, write backup.json,
 * remove the existing period backup, move staging into place and optionally prune.
 *
 * @param {Object} opts
 * @param {String} opts.dir work directory
 * @param {String} opts.location gs:// backup period folder (.../<org>/<instance>/<YYYY-MM>)
 * @param {String} opts.backupId backup id
 * @param {String} opts.meta JSON string of additional backup.json metadata
 * @param {Number} opts.retention if set, number of period folders to keep in the parent folder
 *
 * @returns {Promise<void>}
 */
async function upload(opts) {
  await auth();

  let location = cleanLocation(opts.location);
  let staging = `${location}/.staging-${opts.backupId}`;
  let meta = opts.meta ? JSON.parse(opts.meta) : {};

  let files = await getLocalFiles(opts.dir);
  if( !files.find(f => f.file === ROLES_FILE) ) {
    throw new Error('roles.sql not found in '+opts.dir);
  }
  if( !files.find(f => f.database) ) {
    throw new Error('No database dump files found in '+opts.dir);
  }

  // record the pg_dump version if the dump step wrote it
  let pgDumpVersion = null;
  try {
    pgDumpVersion = (await fs.readFile(path.join(opts.dir, 'pg_dump_version'), 'utf-8')).trim();
  } catch(e) {}

  log('info', 'Uploading backup files to staging', {staging, files: files.map(f => f.file)});
  await gcloud(['cp', ...files.map(f => f.path), staging+'/']);

  // read back uploaded object metadata (gcloud validates crc32c on upload)
  let uploaded = await listObjects(staging);

  let metadata = Object.assign({}, meta, {
    backupId : opts.backupId,
    location,
    completedAt : new Date().toISOString(),
    pgDumpVersion,
    dumpSizeBytes : files.reduce((total, f) => total + f.size, 0),
    roles : ROLES_FILE,
    databases : files.filter(f => f.database).map(f => {
      let obj = uploaded.find(o => o.name === f.file) || {};
      return {
        name : f.database,
        file : f.file,
        sizeBytes : f.size,
        crc32c : obj.crc32c || null
      };
    })
  });

  let metadataFile = path.join(opts.dir, BACKUP_METADATA_FILE);
  await fs.writeFile(metadataFile, JSON.stringify(metadata, null, 2));
  await gcloud(['cp', metadataFile, staging+'/']);

  // remove the existing backup for this period, but only the files directly in the
  // period folder, never other staging folders that may be in progress.
  let existing = await listObjects(location);
  let oldFiles = existing.filter(o => !o.name.includes('/'));
  if( oldFiles.length ) {
    log('info', 'Removing existing period backup files', {location, files: oldFiles.map(o => o.name)});
    await gcloud(['rm', ...oldFiles.map(o => o.url)]);
  }

  // move staging into place (server side copy, same bucket)
  let stagedFiles = await listObjects(staging);
  log('info', 'Moving staging files into period folder', {location});
  await gcloud(['mv', ...stagedFiles.map(o => o.url), location+'/']);

  // cleanup stale staging folders from prior failed runs
  let stale = (await listObjects(location)).filter(o => o.name.startsWith('.staging-'));
  if( stale.length ) {
    log('info', 'Removing stale staging files', {count: stale.length});
    await gcloud(['rm', ...stale.map(o => o.url)], {allowFail: true});
  }

  if( opts.retention ) {
    await prune(path.posix.dirname(location.replace('gs://', '')), parseInt(opts.retention));
  }

  // write a result file the admin service can read from the job logs
  log('info', 'PGFARM_BACKUP_RESULT', {result: metadata});
}

/**
 * @function prune
 * @description keep the newest N period (YYYY-MM) folders in an instance backup folder
 *
 * @param {String} parent bucket/path of the instance backup folder (no gs:// prefix)
 * @param {Number} retention number of period folders to keep
 *
 * @returns {Promise<void>}
 */
async function prune(parent, retention) {
  if( !retention || retention < 1 ) return;

  let parentUrl = 'gs://'+parent;
  let resp = await gcloud(['ls', parentUrl+'/'], {allowFail: true});
  if( resp.code !== 0 ) {
    log('warn', 'Unable to list backup periods for pruning', {parent: parentUrl, error: resp.stderr});
    return;
  }

  let periods = resp.stdout.split('\n')
    .map(l => l.trim().replace(/\/$/, ''))
    .filter(l => l)
    .map(l => l.split('/').pop())
    .filter(p => PERIOD_REGEX.test(p))
    .sort()
    .reverse();

  let remove = periods.slice(retention);
  for( let period of remove ) {
    log('info', 'Pruning old backup period', {period: parentUrl+'/'+period});
    await gcloud(['rm', '-r', parentUrl+'/'+period], {allowFail: true});
  }
}

/**
 * @function download
 * @description download a backup period folder into the work directory and write
 * databases.txt (one non-postgres database name per line) for the restore step.
 *
 * @param {Object} opts
 * @param {String} opts.dir work directory
 * @param {String} opts.location gs:// backup period folder
 *
 * @returns {Promise<void>}
 */
async function download(opts) {
  await auth();

  let location = cleanLocation(opts.location);
  log('info', 'Downloading backup metadata', {location});
  await gcloud(['cp', `${location}/${BACKUP_METADATA_FILE}`, opts.dir+'/']);

  let metadata = JSON.parse(await fs.readFile(path.join(opts.dir, BACKUP_METADATA_FILE), 'utf-8'));
  let urls = [`${location}/${metadata.roles || ROLES_FILE}`];
  for( let db of metadata.databases || [] ) {
    urls.push(`${location}/${db.file}`);
  }

  log('info', 'Downloading backup files', {count: urls.length});
  await gcloud(['cp', ...urls, opts.dir+'/']);

  let databases = (metadata.databases || [])
    .map(db => db.name)
    .filter(name => name !== 'postgres');
  await fs.writeFile(path.join(opts.dir, 'databases.txt'), databases.join('\n')+(databases.length ? '\n' : ''));

  log('info', 'Backup downloaded', {location, databases});
}

const program = new Command();
program.name('pgfarm-backup-job')
  .description('PG Farm backup job runner');

program.command('upload')
  .description('Upload dump files from the work dir to GCS')
  .requiredOption('--dir <dir>', 'work directory', '/work')
  .requiredOption('--location <gsUrl>', 'gs:// backup period folder')
  .requiredOption('--backup-id <id>', 'backup id')
  .option('--meta <json>', 'additional backup.json metadata', process.env.BACKUP_META)
  .option('--retention <n>', 'number of period folders to keep')
  .action(async opts => {
    try {
      await upload(opts);
    } catch(e) {
      log('error', 'Backup upload failed', {error: e.message});
      process.exit(1);
    }
  });

program.command('download')
  .description('Download a backup period folder from GCS to the work dir')
  .requiredOption('--dir <dir>', 'work directory', '/work')
  .requiredOption('--location <gsUrl>', 'gs:// backup period folder')
  .action(async opts => {
    try {
      await download(opts);
    } catch(e) {
      log('error', 'Backup download failed', {error: e.message});
      process.exit(1);
    }
  });

program.parse();
