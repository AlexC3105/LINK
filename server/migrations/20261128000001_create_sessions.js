'use strict';

/**
 * sessions: one row per sign-in. Access tokens carry the session id, and every refresh token belongs to a
 * session (its token family). Revoking a session invalidates its access tokens, refresh tokens and sockets.
 *
 * Existing refresh tokens have no session, so they are revoked here and their users sign in again.
 */

exports.up = async function up(knex) {
  await knex.schema.createTable('sessions', (t) => {
    t.uuid('id').primary();
    t.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('last_used_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('expires_at', { useTz: true }).notNullable();
    t.timestamp('revoked_at', { useTz: true });
    t.text('revoke_reason');
  });
  await knex.raw(
    "ALTER TABLE sessions ADD CONSTRAINT sessions_revoke_reason_check CHECK (revoke_reason IS NULL OR revoke_reason IN ('logout','logout_all','refresh_replay'))"
  );
  await knex.raw('CREATE INDEX sessions_active_user_idx ON sessions (user_id) WHERE revoked_at IS NULL');

  await knex.raw('UPDATE refresh_tokens SET revoked_at = NOW() WHERE revoked_at IS NULL');
  await knex.schema.alterTable('refresh_tokens', (t) => {
    t.uuid('session_id').references('id').inTable('sessions').onDelete('CASCADE');
  });
  await knex.raw('DROP INDEX IF EXISTS idx_refresh_tokens_token_hash');
  await knex.raw('ALTER TABLE refresh_tokens ADD CONSTRAINT refresh_tokens_token_hash_unique UNIQUE (token_hash)');
  await knex.raw(
    'ALTER TABLE refresh_tokens ADD CONSTRAINT refresh_tokens_session_required CHECK (session_id IS NOT NULL OR revoked_at IS NOT NULL)'
  );
  await knex.raw('CREATE INDEX refresh_tokens_session_idx ON refresh_tokens (session_id)');
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS refresh_tokens_session_idx');
  await knex.raw('ALTER TABLE refresh_tokens DROP CONSTRAINT IF EXISTS refresh_tokens_session_required');
  await knex.raw('ALTER TABLE refresh_tokens DROP CONSTRAINT IF EXISTS refresh_tokens_token_hash_unique');
  await knex.raw('CREATE INDEX IF NOT EXISTS idx_refresh_tokens_token_hash ON refresh_tokens (token_hash)');
  await knex.schema.alterTable('refresh_tokens', (t) => {
    t.dropColumn('session_id');
  });
  await knex.schema.dropTableIfExists('sessions');
};
