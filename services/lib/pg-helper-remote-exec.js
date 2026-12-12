import config from "./config.js";
import fetch from "node-fetch";
import pgHelperAuth from "./pg-helper-auth.js";

/**
 * @function remoteExec
 * @description Send a signed request to the pg-helper container of a pg farm instance pod.
 * Requests are signed with the admin service's pg-helper signing key, see lib/pg-helper-auth.js.
 *
 * @param {Object} instance instance object, requires name and hostname
 * @param {String} path api path to execute
 * @param {Object} opts
 * @param {String} opts.method http method.  Default POST
 * @param {Object} opts.body json body
 * @param {Number} opts.timeout request timeout in ms.  Default 60000
 *
 * @returns {Promise<Object>} fetch response
 */
async function remoteExec(instance, path, opts={}) {
  let method = opts.method || 'POST';
  let body = opts.body !== undefined ? JSON.stringify(opts.body) : '';

  let headers = pgHelperAuth.sign({
    method,
    path,
    instanceName : instance.name,
    body
  });
  if( body ) headers['Content-Type'] = 'application/json';

  const url = `http://${instance.hostname}:${config.pgHelper.port}${path}`;
  return fetch(url, {
    method,
    headers,
    body : body || undefined,
    signal : AbortSignal.timeout(opts.timeout || 60000)
  });
}

export default remoteExec;
