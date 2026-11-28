'use strict';

/**
 * Guarded migration commands.
 *
 *   node scripts/db.js migrate
 *   node scripts/db.js rollback --yes
 *
 * - The target comes from server/.env.local. An exported DATABASE_URL is used only when there is no
 *   .env.local. If both exist and differ, the command stops instead of silently using either.
 * - The target is shown as host, port and database name. The password is never printed.
 * - The database name must start with "link_", so these commands cannot run against an unrelated database.
 * - rollback removes every table and requires --yes.
 */

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const envFile = path.join(root, '.env.local');

function readEnvFile() {
  if (!fs.existsSync(envFile)) return null;
  const line = fs.readFileSync(envFile, 'utf8').split('\n').find((l) => l.startsWith('DATABASE_URL='));
  return line ? line.slice('DATABASE_URL='.length).trim() : null;
}

function describe(url) {
  const u = new URL(url);
  return `${u.hostname}:${u.port || 5432}/${decodeURIComponent(u.pathname.slice(1))}`;
}

function fail(message) {
  console.error(`db: ${message}`);
  process.exit(1);
}

function resolveTarget() {
  const fromFile = readEnvFile();
  const fromEnv = process.env.DATABASE_URL || null;
  if (fromFile && fromEnv && fromFile !== fromEnv) {
    fail(
      `DATABASE_URL in your shell (${describe(fromEnv)}) differs from .env.local (${describe(fromFile)}). ` +
        'Unset one of them so the target is unambiguous.'
    );
  }
  const url = fromFile || fromEnv;
  if (!url) fail('no DATABASE_URL found. Run `npm run setup:env` or export DATABASE_URL.');
  let name;
  try {
    name = decodeURIComponent(new URL(url).pathname.slice(1));
  } catch {
    fail('DATABASE_URL is not a valid URL.');
  }
  if (!/^link_[a-z0-9_]+$/.test(name)) {
    fail(`refusing to use database "${name}". This project only migrates databases whose name starts with "link_".`);
  }
  return url;
}

async function main() {
  const [command, ...flags] = process.argv.slice(2);
  if (command !== 'migrate' && command !== 'rollback') fail('usage: node scripts/db.js migrate | rollback --yes');
  const url = resolveTarget();
  console.log(`db: target ${describe(url)}`);
  if (command === 'rollback' && !flags.includes('--yes')) {
    fail('rollback removes every table in the target. Re-run with --yes to confirm: npm run db:rollback -- --yes');
  }
  const knex = require('knex')({ client: 'pg', connection: url, migrations: { directory: path.join(root, 'migrations'), tableName: 'knex_migrations' } });
  try {
    if (command === 'migrate') {
      const [batch, files] = await knex.migrate.latest();
      console.log(files.length ? `db: batch ${batch} applied ${files.length} migrations` : 'db: already up to date');
    } else {
      const [, files] = await knex.migrate.rollback(undefined, true);
      console.log(`db: rolled back ${files.length} migrations`);
    }
  } finally {
    await knex.destroy();
  }
}

main().catch((err) => fail(err.code ? `failed (${err.code})` : 'failed'));
