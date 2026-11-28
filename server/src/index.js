#!/usr/bin/env node
'use strict';

const { loadConfig } = require('./config');
const { createLogger } = require('./logger');
const { createPool } = require('./db');
const { createApp } = require('./app');

function main() {
  const logger = createLogger({ silent: process.env.LOG_LEVEL === 'silent' });
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    logger.error('config_invalid', { reason: err.message });
    process.exit(1);
  }
  const pool = createPool(config.databaseUrl, logger);
  const server = createApp({ config, pool, logger });

  server.httpServer.listen(config.port, config.host, () => {
    const { port } = server.httpServer.address();
    logger.info('listening', { url: `http://${config.host}:${port}` });
  });

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    logger.info('shutting_down', { signal });
    setTimeout(() => process.exit(1), 10_000).unref();
    await server.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
