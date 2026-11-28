'use strict';

/**
 * conversation_members.
 * Soft membership: left_at NULL = active. Rejoin = a new row. Authorization checks
 * for an active membership. role: owner | admin | member.
 */

exports.up = async function up(knex) {
  await knex.schema.createTable('conversation_members', (t) => {
    t.uuid('id').primary();
    t.uuid('conversation_id').notNullable().references('id').inTable('conversations').onDelete('CASCADE');
    t.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    t.text('role').notNullable().defaultTo('member');
    t.timestamp('joined_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('left_at', { useTz: true });
    t.uuid('added_by').references('id').inTable('users');
  });
  await knex.raw(
    "ALTER TABLE conversation_members ADD CONSTRAINT conversation_members_role_check CHECK (role IN ('owner','admin','member'))"
  );
  // At most one ACTIVE membership per (conversation, user).
  await knex.raw(
    'CREATE UNIQUE INDEX conversation_members_active_unique_idx ON conversation_members (conversation_id, user_id) WHERE left_at IS NULL'
  );
  // "my conversations" and "members of a conversation" (active only).
  await knex.raw(
    'CREATE INDEX conversation_members_active_user_idx ON conversation_members (user_id) WHERE left_at IS NULL'
  );
  await knex.raw(
    'CREATE INDEX conversation_members_active_conversation_idx ON conversation_members (conversation_id) WHERE left_at IS NULL'
  );
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('conversation_members');
};
