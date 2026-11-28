'use strict';

/**
 * messages: matches the runtime (messageRoutes): id (uuid from Node), user_id FK,
 * text, created_at. GET is owner-scoped (WHERE user_id = current user) and orders by created_at.
 */

exports.up = async function up(knex) {
  await knex.schema.createTable('messages', (t) => {
    t.uuid('id').primary();
    t.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    t.text('text').notNullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index('user_id', 'idx_messages_user_id');
    t.index('created_at', 'idx_messages_created_at');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('messages');
};
