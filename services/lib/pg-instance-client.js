import PG from 'pg';
import pgFormat from 'pg-format';
import logger from './logger.js';
import config from './config.js';
import pgAdminClient from './pg-admin-client.js';
import grantDefinitions from './grant-definitions.js';

/**
 * @class PGInstance
 * @description A class for interacting with postgres instances.  Each query
 * will open and close a connection to the database.
 */
class PGInstance {

  constructor() {
    // https://www.postgresql.org/docs/current/ddl-priv.html
    this.ALL_PRIVILEGE = 'ALL';
    this.ALL_PRIVILEGES = 'ALL PRIVILEGES';

    this.ALL = {
      TABLES : 'ALL TABLES',
      FUNCTIONS : 'ALL FUNCTIONS',
      SEQUENCES : 'ALL SEQUENCES',
      TYPES : 'ALL TYPES'
    }
    this.ALL_KEYWORD_ARRAY = Object.values(this.ALL);

    this.GRANTS = grantDefinitions.GRANTS;
  }

  async getConnection(opts={}, attempts=3) {
    let error;

    if( opts.host !== '/var/run/postgresql' ) {
      let db = await pgAdminClient.getInstanceByHostname(opts.host);
      if( db.state !== 'RUN' ) {
        throw new Error('Database instance is currently in a '+db.state+' state. The database instance must be in a RUN state before trying this operation.');
      }
    }

    for( let i = 0; i < attempts; i++ ) {
      try {
        let client = new PG.Client(opts);
        await client.connect();
        return client;
      } catch(e) {
        error = e;

        // during a password sync/rotation the instance may already have the pending password,
        // see instance.getConnection()
        if( e.code === '28P01' && opts.fallbackPassword && opts.password !== opts.fallbackPassword ) {
          logger.info('Password rejected, retrying with the pending password', opts.host);
          opts = {...opts, password: opts.fallbackPassword};
          i--;
          continue;
        }

        logger.warn('Error connecting to database, attempt='+i, opts.host, e);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }

    throw error;
  }

  async query(connection, query, args) {
    const client = await this.getConnection(connection);

    try {
      let result = await client.query(query, args);
      await client.end();
      return result;
    } catch(e) {
      await client.end();
      throw e;
    }
  }

  async ensurePgDatabase(connection, dbName) {
    let query = pgFormat(`SELECT FROM pg_database WHERE datname = %L`, dbName);
    let resp = await this.query(connection, query);
    let exists = (resp.rows.length > 0);

    if( exists ) {
      await this.revokePublicOnPublic(connection);
      await this.revokePublicOnDatabase(connection, dbName);
      return;
    }

    logger.info('Creating database '+dbName+' on instance', connection.host);
    query = pgFormat(`CREATE DATABASE %I`, dbName);
    await this.query(connection, query);

    await this.revokePublicOnPublic(connection);
    await this.revokePublicOnDatabase(connection, dbName);
  }

  /**
   * @method revokePublicOnPublic
   * @description Revoke all privileges on the public schema from the public role.
   * By default ALL users have usage on the public schema and we dont want that.
   *
   * @returns
   */
  async revokePublicOnPublic(connection) {
    logger.info('Revoking public on public schema');
    let query = `REVOKE ALL ON SCHEMA public FROM public`;
    return this.query(connection, query);
  }

  /**
   * @description Revoke all privileges on the database from the public role.
   * We want to be able to revoke database access for a user.
   * @param {*} connection
   * @param {*} dbName
   * @returns
   */
  async revokePublicOnDatabase(connection, dbName) {
    logger.info('Revoking public on database', dbName);
    let query = pgFormat(`REVOKE TEMPORARY ON DATABASE %I FROM public`, dbName);
    return this.query(connection, query);
  }

  async createOrUpdatePgUser(connection, opts={}) {
    let query = pgFormat(`SELECT * FROM pg_catalog.pg_user WHERE usename = %L`, opts.username);
    let resp = await this.query(connection, query);
    let exists = (resp.rows.length > 0);

    if( exists ) {
      return this.alterPgUserPassword(connection, opts);
    }

    let noinherit = '';
    if( opts.noinherit ) {
      noinherit = 'NOINHERIT';
    }

    query = pgFormat(`CREATE ROLE %I WITH LOGIN ${noinherit} PASSWORD %L`, opts.username, opts.password);
    return this.query(connection, query);
  }

  async reassignOwnedBy(connection, opts={}) {
    let query = pgFormat(`REASSIGN OWNED BY %I TO ${config.pgInstance.adminRole}`, opts.username);
    return this.query(connection, query);
  }

  /**
   * @method deletePgUser
   * @description Delete a user from the database.  This will also reassign any objects owned by
   * the user to the admin role.
   *
   * @param {Object} connection connection object
   * @param {Object} opts
   * @param {String} opts.username username to delete
   * @returns {Promise<Array>} array of responses from the queries
   */
  async deletePgUser(connection, opts={}) {
    let responses = [];

    let query = pgFormat(`REVOKE ALL PRIVILEGES ON DATABASE "${connection.database}" FROM %I;`, opts.username);
    responses.push(await this.query(connection, query));

    query = pgFormat(`DROP USER %I`, opts.username);
    responses.push(await this.query(connection, query));

    return responses;
  }

  async alterPgUserPassword(connection, opts={}) {
    let query = pgFormat(`ALTER USER %I WITH PASSWORD %L`, opts.username, opts.password);
    return this.query(connection, query);
  }

  async ensurePgSchema(connection, schemaName) {
    let query = pgFormat(`CREATE SCHEMA IF NOT EXISTS %I`, schemaName);
    return this.query(connection, query);
  }

  async getTableSequenceNames(con, schemaName, tableName) {
    let resp = await this.query(con, pgFormat(`
    SELECT
        a.attname AS column_name,
        s.relname AS sequence_name
    FROM
        pg_class t
        JOIN pg_attribute a ON a.attrelid = t.oid
        JOIN pg_depend d ON d.refobjid = t.oid AND d.refobjsubid = a.attnum
        JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
    WHERE
        t.relname = %L
        AND t.relnamespace IN (SELECT oid FROM pg_namespace WHERE nspname = %L);`,
    tableName, schemaName));

    return resp.rows.map(row => row.sequence_name)
  };

  /**
   * @method grantSchemaObjectAccess
   *
   * @param {*} connection connection object
   * @param {*} schemaName schema name
   * @param {*} roleName username
   * @param {*} permission pg privileges.  Can be an array of privileges or ALL
   * @param {*} objectName can be a table, function, sequence, or type or ALL TABLES, ALL FUNCTIONS, ALL SEQUENCES, ALL TYPES
   *
   * @returns {Promise}
   */
  grantSchemaObjectAccess(connection, schemaName, roleName, permission, objectName, type) {
    if( !schemaName ) throw new Error('schemaName is required');
    if( !roleName ) throw new Error('roleName is required');
    if( !objectName ) throw new Error('objectName is required');
    if( !permission ) throw new Error('permission is required');

    // there is no revoke ALL TYPES in postgres so we have to do it manually :(
    if( objectName === this.ALL.TYPES ) {
      let query = pgFormat(`DO $$
        DECLARE
            r RECORD;
        BEGIN
            FOR r IN
                SELECT n.nspname as schema_name, t.typname as type_name
                FROM pg_type t
                LEFT JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
                WHERE n.nspname = %L AND
                t.typtype = 'e'
            LOOP
                EXECUTE 'GRANT ${permission} ON TYPE ' || quote_ident(r.schema_name) || '.' || quote_ident(r.type_name) || ' TO "${roleName}"';
            END LOOP;
        END $$;`, schemaName);
      logger.info('Running revoke all types query', query);
      return this.query(connection, query);
    } else if( !this.ALL_KEYWORD_ARRAY.includes(objectName) ) {
      objectName = `${type} "${schemaName}"."${objectName}"`;
    } else {
      objectName += ` IN SCHEMA "${schemaName}"`;
    }


    if( Array.isArray(permission) ) {
      permission = permission.join(', ');
    }

    let query = pgFormat(`GRANT ${permission} ON ${objectName} TO %I`, roleName);
    logger.info('Running grant schema object query', query);

    return this.query(connection, query);
  }

  revokeSchemaObjectAccess(connection, schemaName, roleName, permission, objectName, type) {
    if( !schemaName ) throw new Error('schemaName is required');
    if( !roleName ) throw new Error('roleName is required');
    if( !permission ) throw new Error('permission is required');
    if( !objectName ) throw new Error('objectName is required');

    // there is no revoke ALL TYPES in postgres so we have to do it manually :(
    if( objectName === this.ALL.TYPES ) {
      let query = pgFormat(`DO $$
        DECLARE
            r RECORD;
        BEGIN
            FOR r IN
                SELECT n.nspname as schema_name, t.typname as type_name
                FROM pg_type t
                LEFT JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
                WHERE n.nspname = %L AND
                t.typtype = 'e'
            LOOP
                EXECUTE 'REVOKE ${permission} ON TYPE ' || quote_ident(r.schema_name) || '.' || quote_ident(r.type_name) || ' FROM "${roleName}"';
            END LOOP;
        END $$;`, schemaName);
      logger.info('Running revoke all types query', query);
      return this.query(connection, query);
    } else if( !this.ALL_KEYWORD_ARRAY.includes(objectName) ) {
      objectName = `${type} "${schemaName}"."${objectName}"`;
    } else {
      objectName += ` IN SCHEMA "${schemaName}"`;
    }

    if( Array.isArray(permission) ) {
      permission = permission.join(', ');
    }

    let query = pgFormat(`REVOKE ${permission} ON ${objectName} FROM %I`, roleName);
    logger.info('Running revoke schema object query', query);
    return this.query(connection, query);
  }

  /**
   * @method grantSchemaAccess
   *
   * @param {*} connection
   * @param {*} schemaName
   * @param {*} roleName
   * @param {*} permission
   * @returns
   */
  grantSchemaAccess(connection, schemaName, roleName, permission) {
    if( Array.isArray(permission) ) {
      permission = permission.join(', ');
    }
    let query = pgFormat(`GRANT ${permission} ON SCHEMA "%s" TO "%s"`, schemaName, roleName);
    return this.query(connection, query);
  }

  revokeSchemaAccess(connection, schemaName, roleName, permission) {
    if( Array.isArray(permission) ) {
      permission = permission.join(', ');
    }
    let query = pgFormat(`REVOKE ${permission} ON SCHEMA "%s" FROM "%s"`, schemaName, roleName);
    logger.info('Running revoke schema access query', query);
    return this.query(connection, query);
  }

  grantDatabaseAccess(connection, dbName, roleName, permission) {
    if( Array.isArray(permission) ) {
      permission = permission.join(', ');
    }
    let query = pgFormat(`GRANT ${permission} ON DATABASE "%s" TO "%s"`, dbName, roleName);
    return this.query(connection, query);
  }

  revokeDatabaseAccess(connection, dbName, roleName, permission) {
    if( Array.isArray(permission) ) {
      permission = permission.join(', ');
    }
    let query = pgFormat(`REVOKE ${permission} ON DATABASE "%s" FROM "%s"`, dbName, roleName);
    return this.query(connection, query);
  }

  async dropUser(connection, username) {
    let query = pgFormat(`REASSIGN OWNED BY %I to ${config.pgInstance.adminRole}`, username);
    await this.query(connection, query);

    query = pgFormat(`DROP USER %I`, username);
    return this.query(connection, query);
  }


  enableExtension(connection, extensionName) {
    let query = pgFormat(`CREATE EXTENSION IF NOT EXISTS %s`, extensionName);
    return this.query(connection, query);
  }

  createForeignDataWrapper(connection, databaseName) {
    let host = new URL(config.appUrl).hostname;
    let query = pgFormat(`CREATE SERVER IF NOT EXISTS "%s" FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host '%s', port '5432', dbname '%s');`, databaseName, host, databaseName);
    return this.query(connection, query);
  }

  createFdwUserMapping(connection, serverName, opts={}) {
    if( !opts.roleName ) opts.roleName = 'public';
    if( !opts.remoteRole ) opts.remoteRole = config.pgInstance.publicRole;
    let query = pgFormat(`CREATE USER MAPPING IF NOT EXISTS FOR "%s" SERVER "%s" OPTIONS (user '%s', password '%s');`, opts.roleName, serverName, opts.remoteRole.username, opts.remoteRole.password);
    return this.query(connection, query);
  }

  importForeignSchema(connection, serverName, opts={}) {
    if( !opts.remoteSchema ) opts.remoteSchema = config.pgRest.schema;
    if( !opts.localSchema ) opts.localSchema = serverName.split('/').pop();
    let query = pgFormat(`IMPORT FOREIGN SCHEMA "%s" FROM SERVER "%s" INTO "%s";`, opts.remoteSchema, serverName, opts.localSchema);
    return this.query(connection, query);
  }

  listDatabases(connection) {
    let query = `SELECT datname FROM pg_database WHERE datistemplate = false`;
    return this.query(connection, query);
  }

  /**
   * @method listConnectableDatabases
   * @description List all non-template databases on the instance that accept connections.
   * Includes the 'postgres' database and any databases not registered in the pgfarm
   * admin database.  Role cleanup (DROP OWNED) must be run in every one of these.
   *
   * @param {Object} connection connection object (any database on the instance)
   *
   * @returns {Promise<Array<String>>} database names
   */
  async listConnectableDatabases(connection) {
    let query = `SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname`;
    let resp = await this.query(connection, query);
    return resp.rows.map(row => row.datname);
  }

  /**
   * @method roleExists
   * @description Check if a role exists on the instance (roles are cluster-wide)
   *
   * @param {Object} connection connection object
   * @param {String} roleName role name
   *
   * @returns {Promise<Boolean>}
   */
  async roleExists(connection, roleName) {
    let query = pgFormat(`SELECT 1 FROM pg_roles WHERE rolname = %L`, roleName);
    let resp = await this.query(connection, query);
    return resp.rows.length > 0;
  }

  /**
   * @method getRoleDirectPrivileges
   * @description Get the privileges granted DIRECTLY to a role in the connection's database.
   * Only grants where the role is the grantee are returned (via aclexplode).  Grants inherited
   * through role membership or the PUBLIC pseudo-role are not included, as these are not
   * removed by DROP OWNED.  If the role does not exist, empty results are returned.
   *
   * @param {Object} connection connection object for the database to inspect
   * @param {String} roleName role name
   *
   * @returns {Promise<Object>} {relations: [{schema_name, name, relkind, privileges, column_level}],
   * schemas: [{schema_name, privileges}], defaultAclCount: Number, databasePrivileges: Array<String>}
   */
  async getRoleDirectPrivileges(connection, roleName) {
    let relQuery = pgFormat(`
      WITH r AS (SELECT oid FROM pg_roles WHERE rolname = %L),
      rel AS (
        SELECT n.nspname AS schema_name, c.relname AS name, c.relkind::text AS relkind,
          a.privilege_type, false AS is_column
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(c.relacl) a
        JOIN r ON a.grantee = r.oid
        WHERE c.relkind IN ('r','v','m','f','p')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND n.nspname NOT LIKE 'pg_toast%%'
      ),
      col AS (
        SELECT n.nspname AS schema_name, c.relname AS name, c.relkind::text AS relkind,
          a.privilege_type, true AS is_column
        FROM pg_attribute att
        JOIN pg_class c ON c.oid = att.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(att.attacl) a
        JOIN r ON a.grantee = r.oid
        WHERE att.attacl IS NOT NULL AND NOT att.attisdropped
          AND c.relkind IN ('r','v','m','f','p')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      )
      SELECT schema_name, name, relkind,
        array_agg(DISTINCT privilege_type ORDER BY privilege_type) AS privileges,
        bool_and(is_column) AS column_level
      FROM (SELECT * FROM rel UNION ALL SELECT * FROM col) x
      GROUP BY schema_name, name, relkind
      ORDER BY schema_name, name`, roleName);

    let schemaQuery = pgFormat(`
      WITH r AS (SELECT oid FROM pg_roles WHERE rolname = %L)
      SELECT n.nspname AS schema_name,
        array_agg(DISTINCT a.privilege_type ORDER BY a.privilege_type) AS privileges
      FROM pg_namespace n
      CROSS JOIN LATERAL aclexplode(n.nspacl) a
      JOIN r ON a.grantee = r.oid
      WHERE n.nspname NOT LIKE 'pg_%%' AND n.nspname <> 'information_schema'
      GROUP BY n.nspname
      ORDER BY n.nspname`, roleName);

    let defaultAclQuery = pgFormat(`
      WITH r AS (SELECT oid FROM pg_roles WHERE rolname = %L)
      SELECT count(*)::int AS count
      FROM pg_default_acl d
      CROSS JOIN LATERAL aclexplode(d.defaclacl) a
      JOIN r ON a.grantee = r.oid`, roleName);

    let dbQuery = pgFormat(`
      WITH r AS (SELECT oid FROM pg_roles WHERE rolname = %L)
      SELECT array_agg(DISTINCT a.privilege_type ORDER BY a.privilege_type) AS privileges
      FROM pg_database d
      CROSS JOIN LATERAL aclexplode(d.datacl) a
      JOIN r ON a.grantee = r.oid
      WHERE d.datname = current_database()`, roleName);

    let relations = await this.query(connection, relQuery);
    let schemas = await this.query(connection, schemaQuery);
    let defaultAcl = await this.query(connection, defaultAclQuery);
    let dbPrivs = await this.query(connection, dbQuery);

    return {
      relations : relations.rows,
      schemas : schemas.rows,
      defaultAclCount : defaultAcl.rows[0]?.count || 0,
      databasePrivileges : dbPrivs.rows[0]?.privileges || []
    };
  }

  /**
   * @method terminateRoleSessions
   * @description Terminate all active backend sessions for a role
   *
   * @param {Object} connection connection object
   * @param {String} roleName role name
   *
   * @returns {Promise<Number>} number of sessions terminated
   */
  async terminateRoleSessions(connection, roleName) {
    let query = pgFormat(`
      SELECT pg_terminate_backend(pid) AS terminated
      FROM pg_stat_activity
      WHERE usename = %L AND pid <> pg_backend_pid()`, roleName);
    let resp = await this.query(connection, query);
    return resp.rows.length;
  }

  /**
   * @method dropOwnedByRole
   * @description Reassign objects owned by the role to the admin role, then drop all
   * remaining privileges (grants, default privileges, user mappings) for the role in
   * the connection's database.  Must be run in every database on the instance before
   * the role can be dropped.
   *
   * @param {Object} connection connection object for the database to clean
   * @param {String} roleName role name
   *
   * @returns {Promise}
   */
  async dropOwnedByRole(connection, roleName) {
    let query = pgFormat(`REASSIGN OWNED BY %I TO %I; DROP OWNED BY %I;`,
      roleName, config.pgInstance.adminRole, roleName);
    return this.query(connection, query);
  }

  /**
   * @method dropRoleIfExists
   * @description Drop a role if it exists.  DROP OWNED must have been run in every
   * database first.
   *
   * @param {Object} connection connection object
   * @param {String} roleName role name
   *
   * @returns {Promise}
   */
  dropRoleIfExists(connection, roleName) {
    let query = pgFormat(`DROP ROLE IF EXISTS %I`, roleName);
    return this.query(connection, query);
  }

  /**
   * @method schemaExists
   * @description Check if a schema exists in the connection's database
   *
   * @param {Object} connection connection object
   * @param {String} schemaName schema name
   *
   * @returns {Promise<Boolean>}
   */
  async schemaExists(connection, schemaName) {
    let query = pgFormat(`SELECT 1 FROM pg_namespace WHERE nspname = %L`, schemaName);
    let resp = await this.query(connection, query);
    return resp.rows.length > 0;
  }

  /**
   * @method listSchema
   *
   * @description List all schemas in the database
   *
   * @param {Object} connection
   *
   * @returns {Promise}
   **/
  listSchema(connection) {
    let query = `SELECT schema_name, schema_owner FROM information_schema.schemata WHERE schema_name NOT IN ('information_schema', 'pg_catalog')`;
    return this.query(connection, query);
  }

  getSchemaAccess(connection, schemaName) {
    let query = `
      SELECT
        n.nspname AS schema_name,
        r.rolname AS role_name,
        CASE
          WHEN has_schema_privilege(r.rolname, n.nspname, 'USAGE') THEN 'USAGE'
          ELSE NULL
        END AS usage_priv,
        CASE
          WHEN has_schema_privilege(r.rolname, n.nspname, 'CREATE') THEN 'CREATE'
          ELSE NULL
        END AS create_priv
      FROM
        pg_namespace n
        CROSS JOIN pg_roles r`;
    if( schemaName ) {
      query += pgFormat(` WHERE n.nspname = %L`, schemaName);
    } else {
      query += ` WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')`;
    }
    return this.query(connection, query);
  }


  /**
   * @method listTables
   *
   * @description List all tables in the schema
   *
   * @param {Object} connection
   *
   * @returns {Promise}
   **/
  listTables(connection, schemaName) {
    let query = pgFormat(`SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema = %L`, schemaName);
    return this.query(connection, query);
  }

  getDatabaseUsers(connection) {
    let query = `SELECT rolname FROM pg_roles`;
    return this.query(connection, query);
  }

  getTableAccessOverview(connection, databaseName, schemaName) {
    let schemaFilter = '';
    if( schemaName ) {
      schemaFilter = pgFormat(`t.table_schema = %L AND`, schemaName);
    } else {
      schemaFilter = `t.table_schema NOT IN ('pg_catalog', 'information_schema') AND`;
    }

    let query = pgFormat(`
      SELECT
          t.table_schema,
          t.table_name,
          t.table_type,
          ARRAY_AGG(DISTINCT rtg.grantee) FILTER (WHERE rtg.grantee IS NOT NULL AND rtg.grantee NOT IN ('PUBLIC', 'postgres')) AS user_access_list
      FROM
          information_schema.tables t
      LEFT JOIN
          information_schema.role_table_grants rtg ON
              t.table_schema = rtg.table_schema AND
              t.table_name = rtg.table_name
      WHERE
          t.table_catalog = %L AND
          ${schemaFilter}
          TRUE
      GROUP BY
          t.table_schema,
          t.table_name,
          t.table_type
      ORDER BY
          t.table_schema,
          t.table_name;`,
      databaseName);
    return this.query(connection, query);
  }

  /**
   * @method getTableAccess
   * @description Get the access for a table
   *
   * @param {Object} connection
   * @param {String} databaseName
   * @param {String} schemaName
   * @param {String} tableName
   * @returns
   */
  getTableAccess(connection, databaseName, schemaName, tableName) {
    let query = pgFormat(`
      SELECT * FROM
        information_schema.role_table_grants
      WHERE
        table_catalog = %L and
        table_schema = %L and
        table_name = %L`,
      databaseName, schemaName, tableName);
    return this.query(connection, query);
  }

  /**
   * @method getTableAccessByUser
   * @description Get the access for a table by user
   *
   * @param {Object} connection
   * @param {String} databaseName
   * @param {String} schemaName
   * @param {String} username
   *
   * @returns {Promise}
   */
  getTableAccessByUser(connection, databaseName, schemaName, username) {
    let query = pgFormat(`
      SELECT * FROM
        information_schema.role_table_grants
      WHERE
        table_catalog = %L AND
        table_schema = %L AND
        grantee = %L`,
      databaseName, schemaName, username);
    return this.query(connection, query);
  }

  getUsageAccess(connection, schemaName) {
    let query = pgFormat(`SELECT * FROM information_schema.usage_privileges WHERE schema_name = %L`, schemaName);
    return this.query(connection, query);
  }

  getSchemasOverview(connection) {
    let query = pgFormat(`WITH schema_info AS (
    SELECT
        n.nspname AS schema_name,
        COUNT(c.oid) FILTER (WHERE c.relkind IN ('r', 'v')) AS table_count,
        COUNT(DISTINCT c.relowner) AS user_count
    FROM pg_namespace n
    LEFT JOIN pg_class c ON c.relnamespace = n.oid
    WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'
    GROUP BY n.nspname
),
usage_check AS (
    -- LEFT JOIN on pg_roles so this does not throw if the public role does not exist
    SELECT
        n.nspname AS schema_name,
        COALESCE(has_schema_privilege(pr.oid, n.oid, 'USAGE'), false) AS is_public
    FROM pg_namespace n
    LEFT JOIN pg_roles pr ON pr.rolname = %L
    WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'
)
SELECT
    s.schema_name,
    s.table_count,
    s.user_count,
    u.is_public
FROM schema_info s
JOIN usage_check u ON s.schema_name = u.schema_name
ORDER BY s.schema_name;`, config.pgInstance.publicRole.username);
    return this.query(connection, query);
  }

  getDatabaseAccess(connection, dbName) {
    let query = pgFormat(`SELECT
        r.rolname AS role_name,
        d.datname AS database_name,
        CASE
            WHEN has_database_privilege(r.rolname, d.datname, 'CONNECT') THEN 'CONNECT'
            ELSE NULL
        END AS connect_priv,
        CASE
            WHEN has_database_privilege(r.rolname, d.datname, 'CREATE') THEN 'CREATE'
            ELSE NULL
        END AS create_priv,
        CASE
            WHEN has_database_privilege(r.rolname, d.datname, 'TEMPORARY') THEN 'TEMPORARY'
            ELSE NULL
        END AS temporary_priv
    FROM
        pg_database d,
        pg_roles r
    WHERE
        d.datname = %L
    ORDER BY
        d.datname;`, dbName);
    return this.query(connection, query);
  }


}

let inst = new PGInstance();
export default inst;
