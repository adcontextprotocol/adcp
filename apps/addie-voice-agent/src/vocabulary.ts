/**
 * Terms the speech-to-text should recognize as written. Used as Gemini's
 * custom vocabulary and as LiveKit keyterms for providers that accept them.
 * Extend at runtime with ADDIE_LIVEKIT_STT_VOCABULARY (comma-separated).
 */
export const ADDIE_VOCABULARY: readonly string[] = [
  'AdCP',
  'AAO',
  'AgenticAdvertising.org',
  'agentic',
  'Addie',
  'media buy',
  'signals agent',
  'Scope3',
  'LiveKit',
  'Tavus',
  'MCP',
  'A2A',
];

/** Gemini Transcribe Live accepts at most 1,000 custom vocabulary terms. */
export const MAX_VOCABULARY_TERMS = 1000;
const MAX_TERM_LENGTH = 100;

/**
 * Merge the built-in list with extra terms from env. Returns the list plus
 * any validation errors (too many terms, or a term that is too long).
 */
export function resolveVocabulary(extra: string | undefined): { terms: string[]; errors: string[] } {
  const errors: string[] = [];
  const added = (extra ?? '').split(',').map((term) => term.trim()).filter(Boolean);
  const tooLong = added.filter((term) => term.length > MAX_TERM_LENGTH);
  if (tooLong.length > 0) {
    errors.push(`ADDIE_LIVEKIT_STT_VOCABULARY terms must be at most ${MAX_TERM_LENGTH} characters`);
  }
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const term of [...ADDIE_VOCABULARY, ...added]) {
    const key = term.toLowerCase();
    if (seen.has(key) || term.length > MAX_TERM_LENGTH) continue;
    seen.add(key);
    terms.push(term);
  }
  if (terms.length > MAX_VOCABULARY_TERMS) {
    errors.push(`STT vocabulary has ${terms.length} terms; the limit is ${MAX_VOCABULARY_TERMS}`);
  }
  return { terms, errors };
}
