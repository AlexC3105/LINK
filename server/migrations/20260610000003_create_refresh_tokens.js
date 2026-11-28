'use strict';

/**
 * refresh_tokens: matches the refresh-token lifecycle (authRoutes): only the
 * SHA-256 hash is stored; rotation sets rotated_at + replaced_by; logout/reuse set revoked_at.
 * Supersedes backend-js/scripts/refresh_tokens.sql.
 */

exports.up = async function up(knex) {
  await knex.schema.createTable('refresh_tokens', (t) => {
    t.uuid('id').primary();
    t.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    t.text('token_hash').notNullable();
    t.timestamp('expires_at', { useTz: true }).notNullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('rotated_at', { useTz: true });
    t.timestamp('revoked_at', { useTz: true });
    t.uuid('replaced_by').references('id').inTable('refresh_tokens');
    t.text('user_agent');
    t.text('ip_address');
    t.index('user_id', 'idx_refresh_tokens_user_id');
    t.index('token_hash', 'idx_refresh_tokens_token_hash');
    t.index('expires_at', 'idx_refresh_tokens_expires_at');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('refresh_tokens');
};
