'use strict';

const { Pool } = require('pg');

/** Creates the PostgreSQL pool. All queries use parameters. Statements time out after 10 seconds. */
function createPool(databaseUrl, logger) {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 3_000,
    statement_timeout: 10_000,
  });
  pool.on('error', (err) => {
    // An idle client lost its connection. The pool replaces it on the next checkout.
    logger.warn('db_idle_client_error', { code: err && err.code });
  });
  return pool;
}

// Deadlock and serialization failures. PostgreSQL has already rolled the transaction back.
const RETRYABLE_CODES = new Set(['40P01', '40001']);

/**
 * Runs fn(client) inside a transaction and returns its result.
 *
 * - The checked-out client has an 'error' listener for its whole checkout, so a connection that breaks
 *   mid-transaction rejects the current query instead of crashing the process.
 * - A broken connection is destroyed (release(err)), never returned to the pool.
 * - If COMMIT was sent but no answer came back, the outcome is unknown. The error carries
 *   commitUnknown = true and is never retried, so the caller can report "outcome unknown".
 * - A transaction that is known to have rolled back after a deadlock or serialization failure is
 *   retried a bounded number of times. Lock order, not retries, is the primary defence.
 */
async function withTransaction(pool, fn, { retries = 2 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await runTransaction(pool, fn);
    } catch (err) {
      if (attempt < retries && err && err.rolledBack && RETRYABLE_CODES.has(err.code)) continue;
      throw err;
    }
  }
}

async function runTransaction(pool, fn) {
  const client = await pool.connect();
  let broken = null;
  const onError = (err) => {
    broken = broken || err;
  };
  client.on('error', onError);
  let phase = 'begin';
  try {
    await client.query('BEGIN');
    phase = 'body';
    const result = await fn(client);
    phase = 'commit';
    await client.query('COMMIT');
    return result;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    if (isUnavailable(error)) broken = broken || error;
    if (phase === 'commit' && broken) {
      error.commitUnknown = true;
      error.rolledBack = false;
      throw error;
    }
    if (broken) {
      // The session ended before COMMIT, so PostgreSQL discarded the transaction.
      error.rolledBack = true;
    } else {
      try {
        await client.query('ROLLBACK');
        error.rolledBack = true;
      } catch (rollbackErr) {
        broken = rollbackErr;
        error.rolledBack = phase !== 'commit';
      }
    }
    throw error;
  } finally {
    client.removeListener('error', onError);
    client.release(broken || undefined);
  }
}

// Error codes that mean the database is unreachable rather than the request being wrong.
const UNAVAILABLE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', '57P01', '57P02', '57P03', '08000', '08003', '08006', '08001', '08004']);

function isUnavailable(err) {
  if (!err) return false;
  if (UNAVAILABLE_CODES.has(err.code)) return true;
  return /Connection terminated|timeout exceeded when trying to connect/i.test(String(err.message));
}

module.exports = { createPool, withTransaction, isUnavailable, RETRYABLE_CODES };
