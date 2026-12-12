import express from 'express';
import { logReqMiddleware } from '@ucd-lib/logger';
import config from '../../lib/config.js';
import logger from '../../lib/logger.js';
import pgHelperAuth from '../../lib/pg-helper-auth.js';
import { applyUsers } from './apply-users.js';

/**
 * @function createApp
 * @description create the pg-helper express app.  Every request must be signed by the admin
 * service (see lib/pg-helper-auth.js).  The sidecar only has the public key(s), never talks to
 * the admin database and holds no platform credentials.
 *
 * @param {Object} opts
 * @param {String} opts.instanceName this instance's name.  Default config.pgInstance.name
 * @param {String} opts.publicKeys PEM encoded public key(s).  Default PG_HELPER_PUBLIC_KEYS
 * @param {Object} opts.connection pg connection options for applying users.  Default unix socket
 *
 * @returns {Object} express app
 */
function createApp(opts={}) {
  const instanceName = opts.instanceName || config.pgInstance.name;
  const publicKeys = pgHelperAuth.parsePublicKeys(
    opts.publicKeys || process.env.PG_HELPER_PUBLIC_KEYS || config.pgHelper.signing.publicKeys
  );

  if( !publicKeys.length ) {
    logger.error('No pg-helper public keys configured (PG_HELPER_PUBLIC_KEYS), all requests will be rejected');
  }

  const app = express();
  app.use(logReqMiddleware(logger));

  // keep the raw body, the signature covers its sha256
  app.use(express.json({
    limit : '1mb',
    verify : (req, res, buf) => { req.rawBody = buf; }
  }));

  /**
   * @function verifySignature
   * @description express middleware rejecting requests not signed by the admin service
   *
   * @param {Object} req express request
   * @param {Object} res express response
   * @param {Function} next
   */
  function verifySignature(req, res, next) {
    let result = pgHelperAuth.verify({
      method : req.method,
      path : req.originalUrl,
      headers : req.headers,
      body : req.rawBody || ''
    }, {publicKeys, instanceName});

    if( !result.ok ) {
      logger.warn('Rejected pg-helper request', req.method, req.originalUrl, result.error);
      return res.status(401).json({error: 'unauthorized'});
    }
    next();
  }

  /**
   * Create or update instance roles with the given passwords, in one transaction.
   * Body: {users: [{username, password, type}]}
   */
  app.post('/users/apply', verifySignature, async (req, res) => {
    try {
      let results = await applyUsers(req.body?.users, {connection: opts.connection});
      logger.info('Applied users', results.map(r => r.username+':'+r.action).join(','));
      res.json({instance: instanceName, users: results});
    } catch(e) {
      // never log the request body, it contains passwords
      logger.error('Apply users failed', e.message);
      res.status(500).json({error: 'apply users failed: '+e.message});
    }
  });

  app.use((req, res) => {
    res.status(404).json({error: 'not found'});
  });

  // malformed json etc.  Don't echo the body.
  app.use((err, req, res, next) => {
    res.status(err.status || 400).json({error: 'bad request'});
  });

  return app;
}

export { createApp };
