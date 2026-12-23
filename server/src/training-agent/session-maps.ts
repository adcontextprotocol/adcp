/** Retention limits for the in-process per-session stores (#6473). */
export const MAX_AUDIENCES_PER_SESSION = 500;
export const MAX_EVENT_SOURCES_PER_SESSION = 100;
export const MAX_SESSIONS_PER_STORE = 10_000;

/** A session's map in `store`, evicting the least recently written session
 * once the store holds MAX_SESSIONS_PER_STORE. Entries within a session are
 * never evicted, because buyers hold references to them: callers reject new
 * ids at the per-session limit instead. */
export function sessionMap<V>(store: Map<string, Map<string, V>>, sessionKey: string): Map<string, V> {
  const map = store.get(sessionKey) ?? new Map<string, V>();
  store.delete(sessionKey);
  store.set(sessionKey, map);
  if (store.size > MAX_SESSIONS_PER_STORE) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  return map;
}

/** Per-item error for a new id in a full session map. */
export function sessionLimitError(label: string, limit: number) {
  return {
    code: 'INVALID_STATE',
    message: `${label} limit reached for this account (max ${limit}). Delete unused entries or update an existing one.`,
    recovery: 'correctable',
    details: { limit },
  };
}
