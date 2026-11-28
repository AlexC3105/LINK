'use strict';

/**
 * conversations.
 * type: 'direct' | 'group'. direct_key is a canonical sorted-pair key used to dedupe
 * 1:1 conversations (NULL for groups; UNIQUE allows many NULLs in Postgres).
 */

exports.up = async function up(knex) {
  await knex.schema.createTable('conversations', (t) => {
    t.uuid('id').primary();
    t.text('type').notNullable();
    t.text('title');
    t.uuid('created_by').notNullable().references('id').inTable('users');
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.text('direct_key').unique();
  });
  await knex.raw(
    "ALTER TABLE conversations ADD CONSTRAINT conversations_type_check CHECK (type IN ('direct','group'))"
  );
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('conversations');
};
