'use strict';

/**
 * Creates an isolated, migrated database for one test file on the disposable cluster
 * named by TEST_DATABASE_URL, and drops it afterwards.
 */

const crypto = require('node:crypto');
const path = require('node:path');
const { Client } = require('pg');
const knexFactory = require('knex');

function adminUrl() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error('TEST_DATABASE_URL is not set. Use `npm run test:local` to start a disposable cluster.');
  }
  return url;
}

function withDatabase(url, name) {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

async function createTestDatabase({ migrate = true } = {}) {
  const name = `link_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = new Client({ connectionString: adminUrl() });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = withDatabase(adminUrl(), name);
  const knex = knexFactory({
    client: 'pg',
    connection: url,
    migrations: { directory: path.resolve(__dirname, '../../migrations'), tableName: 'knex_migrations' },
  });
  if (migrate) await knex.migrate.latest();
  return {
    name,
    url,
    knex,
    async drop() {
      await knex.destroy();
      const c = new Client({ connectionString: adminUrl() });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}

module.exports = { createTestDatabase, adminUrl };
