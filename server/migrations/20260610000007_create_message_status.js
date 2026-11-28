'use strict';

/**
 * message_status: per-recipient delivery/read state.
 *
 * Per-recipient state attaches as (message_id, user_id) rows.
 * `user_id` is the RECIPIENT (never the sender). Two nullable
 * timestamps model the monotonic progression: delivered_at, then read_at (read implies delivered).
 *
 * Composite primary key (message_id, user_id): this is a status/junction table, so the natural key
 * is the pair. It also makes the upserts clean (ON CONFLICT (message_id, user_id)) without needing
 * a synthetic uuid id. There is no DB-side uuid default in this schema (ids are minted in Node).
 */

exports.up = async function up(knex) {
  await knex.schema.createTable('message_status', (t) => {
    t.uuid('message_id').notNullable().references('id').inTable('messages').onDelete('CASCADE');
    t.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    t.timestamp('delivered_at', { useTz: true });
    t.timestamp('read_at', { useTz: true });
    t.primary(['message_id', 'user_id']);
    // "what have I not yet delivered/read" style lookups by recipient.
    t.index('user_id', 'idx_message_status_user');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('message_status');
};
