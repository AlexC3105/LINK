'use strict';

/**
 * JSON-line logger. Fields whose names suggest credentials or message content are redacted.
 */

const REDACT = /pass|token|secret|authorization|cookie|text|email/i;

function redact(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) out[k] = REDACT.test(k) ? '[redacted]' : v;
  return out;
}

function createLogger({ silent = false, sink = console } = {}) {
  const write = (level, event, fields) => {
    if (silent) return;
    const line = JSON.stringify({ t: new Date().toISOString(), level, event, ...redact(fields) });
    if (level === 'error' || level === 'warn') sink.error(line);
    else sink.log(line);
  };
  return {
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
  };
}

module.exports = { createLogger, redact };
