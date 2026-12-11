import { assert } from 'chai';
import sinon from 'sinon';
import express from 'express';
import supertest from 'supertest';
import { reset } from '../helpers/db.js';
import { createOrg, createInstance, createDatabase } from '../helpers/fixtures.js';
import { init, middleware } from '../../services/gateway/lib/http-proxy.js';
import { admin } from '../../services/models/index.js';

const ORG = 'gw-restore-org';

/**
 * PostgREST requests while a restore or archive job owns the instance must not start
 * the instance (which would set it back to RUN mid restore).
 */
describe('http-proxy during restore and archive', function () {

  let agent, startStub;

  before(async function () {
    await reset();
    await createOrg({ name: ORG, title: 'Gateway Restore Org' });
    for( let state of ['RESTORING', 'ARCHIVING'] ) {
      let inst = 'inst-gw-'+state.toLowerCase();
      await createInstance(ORG, { name: inst, state });
      await createDatabase(ORG, inst, { name: 'db-'+state.toLowerCase(), pgrest_hostname: state.toLowerCase()+'.invalid' });
    }

    init();
    const app = express();
    app.use(middleware);
    agent = supertest(app);
  });

  after(async function () {
    await reset();
  });

  beforeEach(function () {
    startStub = sinon.stub(admin, 'startInstance').resolves({ starting: false });
  });

  afterEach(function () {
    sinon.restore();
  });

  for( let [state, word] of [['RESTORING', 'restored'], ['ARCHIVING', 'archived']] ) {
    it(`returns 503 without starting a ${state} instance`, async function () {
      const res = await agent
        .get(`/api/query/${ORG}/db-${state.toLowerCase()}/my_table`)
        .set('Authorization', 'Bearer some-token');
      assert.equal(res.status, 503);
      assert.include(res.text, word);
      assert.isFalse(startStub.called, 'instance should not be started');
    });
  }

});
