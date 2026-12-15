import PG from 'pg';
import pgFormat from 'pg-format';
import config from '../../lib/config.js';

const SYNC_TYPES = ['ADMIN', 'USER', 'PUBLIC', 'PGREST', 'SERVICE_ACCOUNT'];

/**
 * @function validateUsers
 * @description validate an apply users request body
 *
 * @param {Array} users [{username, password, type}]
 *
 * @returns {String|null} error message or null if valid
 */
function validateUsers(users) {
  if( !Array.isArray(users) || !users.length ) {
    return 'users must be a non empty array';
  }
  let seen = new Set();
  for( let user of users ) {
    if( !user || typeof user.username !== 'string' || !user.username ) {
      return 'every user needs a username';
    }
    if( typeof user.password !== 'string' || !user.password ) {
      return 'user '+user.username+' needs a password';
    }
    if( !SYNC_TYPES.includes(user.type) ) {
      return 'user '+user.username+' has an invalid type: '+user.type;
    }
    if( seen.has(user.username) ) {
      return 'duplicate user: '+user.username;
    }
    seen.add(user.username);
  }
  return null;
}

/**
 * @function applyUsers
 * @description create or update instance roles with the given passwords in a single
 * transaction, over the postgres unix socket as the postgres superuser.  Either every
 * user is applied or none are.  Roles are never dropped.
 *
 * Every role except the admin role and the PostgREST authenticator is granted to the
 * authenticator (when it exists), matching user creation in the admin service.
 *
 * Statement logging is turned off for the transaction so passwords are never written to
 * the postgres log.
 *
 * @param {Array} users [{username, password, type}]
 * @param {Object} opts
 * @param {Object} opts.connection pg connection options.  Default unix socket as postgres
 *
 * @returns {Promise<Array>} [{username, action}] action is 'created' or 'updated'
 */
async function applyUsers(users, opts={}) {
  let error = validateUsers(users);
  if( error ) throw new Error(error);

  let client = new PG.Client(opts.connection || {
    host : '/var/run/postgresql',
    user : config.pgInstance.adminRole,
    database : 'postgres'
  });
  await client.connect();

  let results = [];
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL log_statement = 'none'`);
    await client.query(`SET LOCAL log_min_duration_statement = -1`);

    let authenticator = config.pgRest.authenticator.username;
    let resp = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [authenticator]);
    let hasAuthenticator = resp.rows.length > 0;

    for( let user of users ) {
      resp = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [user.username]);
      let exists = resp.rows.length > 0;

      if( exists ) {
        await client.query(pgFormat('ALTER ROLE %I WITH LOGIN PASSWORD %L', user.username, user.password));
      } else {
        let noinherit = user.type === 'PGREST' ? 'NOINHERIT' : '';
        await client.query(pgFormat(`CREATE ROLE %I WITH LOGIN ${noinherit} PASSWORD %L`, user.username, user.password));
        if( user.username === authenticator ) hasAuthenticator = true;
      }

      if( hasAuthenticator &&
          user.username !== config.pgInstance.adminRole &&
          user.username !== authenticator ) {
        await client.query(pgFormat('GRANT %I TO %I', user.username, authenticator));
      }

      results.push({username: user.username, action: exists ? 'updated' : 'created'});
    }

    await client.query('COMMIT');
  } catch(e) {
    try {
      await client.query('ROLLBACK');
    } catch(e2) {}
    throw e;
  } finally {
    await client.end();
  }

  return results;
}

export { applyUsers, validateUsers, SYNC_TYPES };
