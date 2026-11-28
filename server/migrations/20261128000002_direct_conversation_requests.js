'use strict';

/**
 * Direct conversations only, created when the recipient accepts a conversation request.
 *
 * conversation_requests: one row per (requester, recipient email). A request to an address with no account is
 * stored the same way, so the response never reveals whether an account exists. It is linked if that address
 * registers later. Group conversations are out of scope, and the migration refuses to run if any exist.
 * conversations.last_seq: per-conversation message sequence counter.
 */

exports.up = async function up(knex) {
  const groups = await knex.raw("SELECT count(*)::int AS n FROM conversations WHERE type <> 'direct'");
  if (groups.rows[0].n > 0) {
    throw new Error('Group conversations exist. They are out of scope and must be migrated or removed manually first.');
  }
  await knex.raw('ALTER TABLE conversations DROP CONSTRAINT conversations_type_check');
  await knex.raw("ALTER TABLE conversations ADD CONSTRAINT conversations_type_check CHECK (type = 'direct')");
  await knex.raw('ALTER TABLE conversations ALTER COLUMN direct_key SET NOT NULL');
  await knex.schema.alterTable('conversations', (t) => {
    t.bigInteger('last_seq').notNullable().defaultTo(0);
  });

  await knex.schema.createTable('conversation_requests', (t) => {
    t.uuid('id').primary();
    t.uuid('requester_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    t.text('recipient_email').notNullable();
    t.uuid('recipient_id').references('id').inTable('users').onDelete('CASCADE');
    t.text('status').notNullable().defaultTo('pending');
    t.uuid('conversation_id').references('id').inTable('conversations').onDelete('SET NULL');
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('responded_at', { useTz: true });
    t.unique(['requester_id', 'recipient_email'], { indexName: 'conversation_requests_pair_unique' });
  });
  await knex.raw(
    "ALTER TABLE conversation_requests ADD CONSTRAINT conversation_requests_status_check CHECK (status IN ('pending','accepted','declined'))"
  );
  await knex.raw(
    "ALTER TABLE conversation_requests ADD CONSTRAINT conversation_requests_responded_check CHECK ((status = 'pending') = (responded_at IS NULL))"
  );
  await knex.raw(
    'ALTER TABLE conversation_requests ADD CONSTRAINT conversation_requests_email_normalized CHECK (recipient_email = lower(btrim(recipient_email)))'
  );
  await knex.raw('CREATE INDEX conversation_requests_recipient_idx ON conversation_requests (recipient_id, status)');
  await knex.raw('CREATE INDEX conversation_requests_unlinked_idx ON conversation_requests (recipient_email) WHERE recipient_id IS NULL');
  await knex.raw('CREATE INDEX conversation_requests_requester_idx ON conversation_requests (requester_id, created_at)');
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('conversation_requests');
  await knex.schema.alterTable('conversations', (t) => {
    t.dropColumn('last_seq');
  });
  await knex.raw('ALTER TABLE conversations ALTER COLUMN direct_key DROP NOT NULL');
  await knex.raw('ALTER TABLE conversations DROP CONSTRAINT conversations_type_check');
  await knex.raw("ALTER TABLE conversations ADD CONSTRAINT conversations_type_check CHECK (type IN ('direct','group'))");
};
