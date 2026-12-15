/**
 * Spoken filler for live voice/video turns.
 *
 * A short neutral opener ("So...") streamed before the model answers lets the
 * avatar start speaking while routing and the model run. Very short
 * acknowledgements ("yes", "thanks") get no filler: the reply to them is short
 * too, and a "Hmm..." in front of "You're welcome" sounds wrong.
 */

/**
 * Neutral conversational fillers — no ritual praise ("great question") which
 * reads as canned across a session.
 */
export const VOICE_FILLERS: readonly string[] = [
  'So... ',
  'Well... ',
  'Hmm... ',
  'Okay, so... ',
  'Sure... ',
  'Let me think... ',
  'Funny enough... ',
  'Yeah, so... ',
  'Alright... ',
];

/**
 * Spoken after a filler when the turn fails before the model can answer, so
 * the avatar never trails off on "So..." alone. It names no cause and invites
 * the caller to repeat, which starts a fresh turn.
 */
export const VOICE_FILLER_FALLBACK_LINE =
  'Sorry, I lost my train of thought there. Could you say that again?';

const QUESTION_PATTERN = /\b(what|how|why|when|where|who|which|explain|tell me|describe|walk me through|can you|could you|would you|should|is there|are there|do you|does)\b/;

/** Words that, on their own, make an utterance an acknowledgement. */
const ACKNOWLEDGEMENT_WORDS = new Set([
  'yes', 'yeah', 'yep', 'yup', 'ya', 'no', 'nope', 'nah', 'ok', 'okay', 'k',
  'sure', 'thanks', 'thank', 'you', 'so', 'much', 'cool', 'great', 'nice',
  'good', 'perfect', 'awesome', 'got', 'it', 'gotcha', 'right', 'alright',
  'all', 'fine', 'sounds', 'makes', 'sense', 'i', 'see', 'understood',
  'exactly', 'absolutely', 'totally', 'definitely', 'indeed', 'true',
  'please', 'bye', 'goodbye', 'hi', 'hello', 'hey', 'oh', 'ah', 'wow',
  'hmm', 'mm', 'mhm', 'uh', 'um', 'huh', 'well', 'that', "that's", 'thats',
  'is', 'and', 'very', 'really', 'too', 'again', 'for', 'now', 'cheers',
]);

/** Below this many words, an utterance gets a filler only when it asks something. */
const MIN_STATEMENT_WORDS = 3;

/**
 * Whether a spoken turn should get a filler. Every substantive turn does —
 * a question of any length, or a statement of three or more words — unless
 * it is made only of acknowledgement words ("yes", "okay thanks so much").
 */
export function shouldSendVoiceFiller(spokenMessage: string): boolean {
  const normalized = spokenMessage
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[^\p{L}\p{N}'\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return false;
  const words = normalized.split(' ');
  if (words.every((word) => ACKNOWLEDGEMENT_WORDS.has(word))) return false;
  if (spokenMessage.includes('?') || QUESTION_PATTERN.test(normalized)) return true;
  return words.length >= MIN_STATEMENT_WORDS;
}

export function pickVoiceFiller(random: () => number = Math.random): string {
  return VOICE_FILLERS[Math.floor(random() * VOICE_FILLERS.length) % VOICE_FILLERS.length];
}
