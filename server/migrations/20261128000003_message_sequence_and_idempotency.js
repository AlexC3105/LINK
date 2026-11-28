'use strict';

/**
 * messages.seq: gap-free per-conversation order, assigned while the conversation row is locked, so a message
 * with a higher seq can never commit before one with a lower seq.
 * messages.client_message_id: client-generated id. Unique per (conversation, sender), so a retried submission
 * cannot create a second row.
 * Text is stored exactly as submitted: 1 to 2000 characters, not only whitespace, no NUL.
 */

exports.up = async function up(knex) {
  await knex.schema.alterTable('messages', (t) => {
    t.uuid('client_message_id');
    t.bigInteger('seq');
  });
  // Backfill existing rows in their previous order.
  await knex.raw(`
    UPDATE messages m SET seq = o.rn, client_message_id = m.id
      FROM (SELECT id, row_number() OVER (PARTITION BY conversation_id ORDER BY created_at, id) AS rn FROM messages) o
     WHERE o.id = m.id`);
  await knex.raw(`
    UPDATE conversations c SET last_seq = COALESCE((SELECT max(seq) FROM messages m WHERE m.conversation_id = c.id), 0)`);
  await knex.raw('ALTER TABLE messages ALTER COLUMN client_message_id SET NOT NULL');
  await knex.raw('ALTER TABLE messages ALTER COLUMN seq SET NOT NULL');
  await knex.raw(
    'ALTER TABLE messages ADD CONSTRAINT messages_client_id_unique UNIQUE (conversation_id, user_id, client_message_id)'
  );
  await knex.raw('ALTER TABLE messages ADD CONSTRAINT messages_seq_unique UNIQUE (conversation_id, seq)');
  await knex.raw('ALTER TABLE messages ADD CONSTRAINT messages_seq_positive CHECK (seq > 0)');
  await knex.raw(
    "ALTER TABLE messages ADD CONSTRAINT messages_text_check CHECK (char_length(text) BETWEEN 1 AND 2000 AND btrim(text, E' \\t\\r\\n') <> '')"
  );
  await knex.raw('DROP INDEX IF EXISTS idx_messages_conversation_created');
};

exports.down = async function down(knex) {
  await knex.raw(
    'CREATE INDEX IF NOT EXISTS idx_messages_conversation_created ON messages (conversation_id, created_at DESC)'
  );
  await knex.raw('ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_text_check');
  await knex.raw('ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_seq_positive');
  await knex.raw('ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_seq_unique');
  await knex.raw('ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_client_id_unique');
  await knex.schema.alterTable('messages', (t) => {
    t.dropColumn('seq');
    t.dropColumn('client_message_id');
  });
};
