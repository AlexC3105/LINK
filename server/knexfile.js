'use strict';

/**
 * Knex configuration: the single migration path for the backend.
 * Connects using DATABASE_URL, the same source as src/config.js.
 * The npm scripts use scripts/db.js, which adds target checks. This file serves direct knex CLI use.
 */

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required (see docs/local-setup.md).');
}
const connection = process.env.DATABASE_URL;

const base = {
  client: 'pg',
  connection,
  migrations: {
    directory: './migrations',
    tableName: 'knex_migrations',
  },
};

// Knex selects by NODE_ENV (default 'development'); all envs share one migration set.
module.exports = {
  development: base,
  test: base,
  production: base,
};
