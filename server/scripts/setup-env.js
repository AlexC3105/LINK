'use strict';

/**
 * Creates server/.env.local with a freshly generated JWT secret and the local database URL.
 * The file is git-ignored, written with mode 600, and its values are never printed.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const target = path.join(root, '.env.local');
const dbUrlFile = path.join(root, '.local', 'database-url');

if (fs.existsSync(target)) {
  console.log('.env.local already exists. Leaving it unchanged.');
  process.exit(0);
}

let databaseUrl = process.env.DATABASE_URL || '';
if (!databaseUrl && fs.existsSync(dbUrlFile)) {
  databaseUrl = fs.readFileSync(dbUrlFile, 'utf8').trim();
}
if (!databaseUrl) {
  console.error('No database URL found. Run `npm run db:local -- start` first, or set DATABASE_URL.');
  process.exit(1);
}

const lines = [
  'NODE_ENV=development',
  'HOST=127.0.0.1',
  'PORT=3001',
  `DATABASE_URL=${databaseUrl}`,
  `JWT_SECRET=${crypto.randomBytes(48).toString('base64url')}`,
  '',
];
fs.writeFileSync(target, lines.join('\n'), { mode: 0o600, flag: 'wx' });
console.log('Created .env.local (mode 600). Values were not printed.');
