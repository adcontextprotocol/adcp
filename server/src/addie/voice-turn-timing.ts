/**
 * Per-turn latency markers for live voice/video turns.
 *
 * A turn records named markers as milliseconds since the request arrived and
 * emits them on one structured log line (`addie_voice_turn_timing`), so
 * time-to-first-word can be broken down in production logs without tracing.
 * The first mark of a name wins; later marks of the same name are ignored, so
 * a marker inside a loop (first token, first sentence) is safe to call
 * repeatedly. Values are content-free: names and numbers only.
 */

/**
 * Markers the Tavus route records today. Callers may add their own names
 * (for example `first_sentence`); each becomes a `<name>_ms` log field.
 */
export type VoiceTurnMarker =
  | 'auth'
  | 'filler'
  | 'pre_model_db'
  | 'router'
  | 'model_start'
  | 'first_token'
  | (string & {});

export interface VoiceTurnTimer {
  /** Record `name` at the current offset unless already recorded; returns the offset. */
  mark(name: VoiceTurnMarker): number;
  /** Offset of `name`, or undefined when it was never reached. */
  get(name: VoiceTurnMarker): number | undefined;
  /** Milliseconds since the turn started. */
  elapsed(): number;
  /** `{ <name>_ms: offset }` for every recorded marker plus `total_ms`. */
  fields(): Record<string, number>;
}

export function createVoiceTurnTimer(now: () => number = () => performance.now()): VoiceTurnTimer {
  const startedAt = now();
  const marks = new Map<string, number>();
  const elapsed = () => Math.max(0, Math.round(now() - startedAt));
  return {
    mark(name) {
      const existing = marks.get(name);
      if (existing !== undefined) return existing;
      const offset = elapsed();
      marks.set(name, offset);
      return offset;
    },
    get(name) {
      return marks.get(name);
    },
    elapsed,
    fields() {
      const fields: Record<string, number> = {};
      for (const [name, offset] of marks) fields[`${name}_ms`] = offset;
      fields.total_ms = elapsed();
      return fields;
    },
  };
}
