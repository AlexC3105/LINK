'use strict';

/**
 * Attach messages to a conversation.
 *
 * Existing messages predate conversations and are treated as disposable test data, so they are
 * TRUNCATED before conversation_id is made NOT NULL. There is no backfill.
 * This is safe only on a database without real messages.
 */

exports.up = async function up(knex) {
  await knex.raw('TRUNCATE TABLE messages');
  await knex.schema.alterTable('messages', (t) => {
    t.uuid('conversation_id').notNullable().references('id').inTable('conversations').onDelete('CASCADE');
  });
  await knex.raw(
    'CREATE INDEX idx_messages_conversation_created ON messages (conversation_id, created_at DESC)'
  );
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS idx_messages_conversation_created');
  await knex.schema.alterTable('messages', (t) => {
    t.dropColumn('conversation_id');
  });
};
