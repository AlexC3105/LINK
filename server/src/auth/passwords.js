'use strict';

const bcrypt = require('bcryptjs');

// Compared against when an account does not exist, so login takes similar time either way.
let dummyHash = null;

function hashPassword(password, cost) {
  return bcrypt.hash(password, cost);
}

async function verifyPassword(password, hash, cost) {
  if (!hash) {
    dummyHash = dummyHash || (await bcrypt.hash('dummy-password-for-timing', cost));
    await bcrypt.compare(password, dummyHash);
    return false;
  }
  return bcrypt.compare(password, hash);
}

module.exports = { hashPassword, verifyPassword };
