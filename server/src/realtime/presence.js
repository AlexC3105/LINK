'use strict';

/**
 * In-memory presence for one server process. A user is online while at least one socket is connected.
 * State resets on restart.
 */
function createPresence() {
  const state = new Map();

  /** Returns true when the user just came online. */
  function connect(userId) {
    const cur = state.get(userId) || { sockets: 0, lastSeenAt: null };
    cur.sockets += 1;
    state.set(userId, cur);
    return cur.sockets === 1;
  }

  /** Returns the last-seen time when the user just went offline, otherwise null. */
  function disconnect(userId) {
    const cur = state.get(userId);
    if (!cur) return null;
    cur.sockets = Math.max(0, cur.sockets - 1);
    if (cur.sockets === 0) {
      cur.lastSeenAt = new Date().toISOString();
      return cur.lastSeenAt;
    }
    return null;
  }

  function get(userId) {
    const cur = state.get(userId);
    return cur && cur.sockets > 0
      ? { online: true, last_seen_at: null }
      : { online: false, last_seen_at: cur ? cur.lastSeenAt : null };
  }

  return { connect, disconnect, get };
}

module.exports = { createPresence };
