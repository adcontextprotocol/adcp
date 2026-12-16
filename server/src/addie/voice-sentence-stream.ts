/**
 * Sentence-at-a-time answer release for Addie's live voice surface.
 *
 * Every other surface buffers a whole logical turn so the terminal safety
 * pipeline (ritual stripping, persona and outcome-claim checks) runs once over
 * the complete answer. Live video cannot wait for that: text-to-speech should
 * start on the first sentence. This module lets the voice path speak earlier
 * without ever speaking something the pipeline would have changed:
 *
 * - Text is released only at confirmed sentence boundaries, never mid-sentence.
 * - Each release runs the caller's full terminal pipeline over the whole raw
 *   prefix. The release is the pipeline output's extension of what was already
 *   spoken. If the pipeline would rewrite or replace anything (a claim check,
 *   persona scrub, length cap) the releaser halts for the rest of the turn and
 *   the caller delivers the remainder from the normal terminal path.
 * - The caller then reconciles the terminal answer with what was spoken, so
 *   the transcript always equals the spoken text exactly.
 */

import { hasDurableHandlerOutcome, isSideEffectTool } from './side-effect-claims.js';
import { ALWAYS_AVAILABLE_ADMIN_TOOLS, ALWAYS_AVAILABLE_TOOLS } from './tool-sets.js';
import { SOURCE_LOOKUP_TOOL_NAMES } from './failed-lookup-evidence.js';
import { CERTIFICATION_TOOLS } from './outcome-claims.js';

/**
 * Whether a tool could dispatch a side effect: the executor's own
 * classification (name list and prefix rule, or a `mutation` replaySafety
 * annotation), widened to durable certification handlers and to
 * `call_adcp_task`, whose mutation status depends on input not yet produced.
 */
export function isSideEffectCapableTool(tool: { name: string; replaySafety?: string }): boolean {
  return isSideEffectTool(tool.name)
    || tool.replaySafety === 'mutation'
    || hasDurableHandlerOutcome(tool.name)
    || tool.name === 'call_adcp_task';
}

const READ_ONLY_REPLAY_SAFETY = new Set(['pure_local', 'public_read', 'principal_read', 'external_read']);

/**
 * Reviewed read-only tools that predate `replaySafety` annotations. Each one
 * only reads (docs, repositories, community content, schemas, directories,
 * the caller's own escalation/link status) and never writes or calls out to
 * an agent on the user's behalf. Add a tool here only after reading its
 * handler; anything else on a surface keeps the turn buffered.
 */
export const REVIEWED_READ_ONLY_VOICE_TOOLS: ReadonlySet<string> = new Set([
  // knowledge
  'search_docs', 'get_doc', 'search_repos',
  // community and industry research
  'search_slack', 'get_channel_activity', 'read_slack_file', 'search_resources', 'get_recent_news', 'fetch_url',
  // schema reference (validate_json validates locally; it never writes)
  'get_schema', 'list_schemas', 'compare_schema_versions', 'validate_json',
  // working group discovery
  'list_working_groups', 'get_working_group', 'get_my_working_groups', 'list_committee_documents',
  // agent and publisher directory
  'list_agents', 'get_agent', 'list_publishers', 'lookup_domain',
  // image library search
  'search_image_library',
  // always-available reads
  'get_escalation_status', 'get_account_link', 'list_escalations',
]);

/** Explicitly read-only: annotated as a read, or on the reviewed list. */
export function isExplicitlyReadOnlyTool(tool: { name: string; replaySafety?: string }): boolean {
  if (isSideEffectCapableTool(tool)) return false;
  return (tool.replaySafety !== undefined && READ_ONLY_REPLAY_SAFETY.has(tool.replaySafety))
    || REVIEWED_READ_ONLY_VOICE_TOOLS.has(tool.name);
}

/**
 * Escape hatches every routed surface carries whatever the router chose
 * (`getToolsForSets`). Their presence says nothing about this turn's intent,
 * so a streamed turn withholds the ones that are not read-only.
 */
const ESCAPE_HATCH_TOOL_NAMES = new Set<string>([...ALWAYS_AVAILABLE_TOOLS, ...ALWAYS_AVAILABLE_ADMIN_TOOLS]);

/** Why a turn that asked for sentence delivery is buffered instead. */
export type SentenceDeliveryBufferReason =
  | 'isolated_execution'
  | 'github_issue_creation'
  | 'direct_replay_contract'
  | 'action_tools'
  | 'unreviewed_tools'
  | 'escape_hatch_intent';

/**
 * A request that the withheld escape hatches exist for: reaching a person,
 * escalating, or opting out of outreach. Matched on the user's message and,
 * for confirmations ("yes, do that"), on Addie's previous turn. Over-matching
 * only buffers a turn; a missed request would leave the tool unavailable.
 */
const ESCAPE_HATCH_USER_INTENT = new RegExp([
  String.raw`\b(?:escalat\w*|complain\w*|unsubscribe\w*|opt(?:ing)?(?:[- ]?|\s+(?:me|us)\s+)out)\b`,
  String.raw`\b(?:speak|talk|chat|get through)\s+(?:to|with)\s+(?:a |an |the |some |your )?(?:person|people|human|somebody|someone|real person|staff|team|support|manager|admin\w*)\b`,
  String.raw`\b(?:human|real person|live (?:person|agent)|customer service|support (?:team|ticket|request))\b`,
  String.raw`\bstop\s+(?:send\w*|contact\w*|email\w*|messag\w*|reach\w*|spam\w*|call\w*)`,
  String.raw`\b(?:remove|take)\s+me\s+(?:off|from)\b`,
  String.raw`\b(?:mailing|email|contact)\s+list\b`,
  String.raw`\bno\s+more\s+(?:emails?|messages?|outreach|contact)\b`,
  String.raw`\b(?:do not|don't|dont)\s+(?:contact|email|message|call)\b`,
  String.raw`\b(?:report|flag)\s+(?:a |an |this |the |it)`,
  String.raw`\b(?:actual|real|live)\s+(?:person|human|people)\b`,
  String.raw`\bcall\s+(?:me|us)\s+back\b`,
  String.raw`\bquit\s+(?:send\w*|contact\w*|email\w*|messag\w*|call\w*)`,
  String.raw`\bnewsletters?\b`,
  String.raw`\bsomeone\s+(?:who can help|from)\b`,
  String.raw`\badmins?\b`,
].join('|'), 'i');

const ESCAPE_HATCH_OFFER = /\b(?:escalat\w*|flag (?:this|it)|pass (?:this|it) (?:along|on)|support (?:team|request)|(?:the|our) (?:team|staff)|admins?|someone who can help|a (?:person|human)|outreach|opt(?:ing)?[- ]?out|unsubscribe|mailing list|newsletters?|stop (?:sending|contacting|emailing))\b/i;

/** Whether this turn is (or confirms) a request an escape hatch serves. */
export function hasEscapeHatchIntent(userMessage: string, previousAssistantText?: string): boolean {
  if (ESCAPE_HATCH_USER_INTENT.test(userMessage)) return true;
  return previousAssistantText !== undefined && ESCAPE_HATCH_OFFER.test(previousAssistantText);
}

export type SentenceDeliveryPlan =
  | { kind: 'buffer'; reason: SentenceDeliveryBufferReason }
  /** Stream with a read-only surface: `withheld` tools are removed for this turn. */
  | { kind: 'stream'; withheld: string[] };

/**
 * A spoken sentence cannot be retracted, so no side effect may run in a turn
 * whose text is streamed. Decided once, before prompt and tool assembly:
 *
 * - Every tool on the surface must be explicitly read-only (allowlist). A tool
 *   that can act, or one nobody has reviewed, keeps the whole turn buffered
 *   exactly as today, so every terminal claim check runs before speech.
 * - The always-available escape hatches that can act (escalation, outreach
 *   preference, learning capture) are withheld from a streamed turn instead,
 *   unless the user is asking for one ("talk to a human", "stop emailing
 *   me"): that turn keeps them and buffers.
 * - Isolated executions, GitHub issue turns (whose outcome replaces the whole
 *   reply) and replay-contract turns (whose tool surface is pinned) buffer.
 */
export function planSentenceDelivery(input: {
  operationalExecution: boolean;
  githubIssueCreationRequested: boolean;
  hasDirectReplayContract: boolean;
  tools: Iterable<{ name: string; replaySafety?: string }>;
  /** The user's current message, to keep escape hatches when they are asked for. */
  userMessage?: string;
  /** Addie's previous turn: a reply to her own offer ("yes, do that") counts too. */
  previousAssistantText?: string;
}): SentenceDeliveryPlan {
  if (!input.operationalExecution) return { kind: 'buffer', reason: 'isolated_execution' };
  if (input.githubIssueCreationRequested) return { kind: 'buffer', reason: 'github_issue_creation' };
  if (input.hasDirectReplayContract) return { kind: 'buffer', reason: 'direct_replay_contract' };
  const withheld: string[] = [];
  let unreviewed = false;
  for (const tool of input.tools) {
    if (isExplicitlyReadOnlyTool(tool)) continue;
    if (ESCAPE_HATCH_TOOL_NAMES.has(tool.name)) {
      withheld.push(tool.name);
      continue;
    }
    if (isSideEffectCapableTool(tool)) return { kind: 'buffer', reason: 'action_tools' };
    unreviewed = true;
  }
  if (unreviewed) return { kind: 'buffer', reason: 'unreviewed_tools' };
  if (withheld.length > 0 && hasEscapeHatchIntent(input.userMessage ?? '', input.previousAssistantText)) {
    return { kind: 'buffer', reason: 'escape_hatch_intent' };
  }
  return { kind: 'stream', withheld };
}

/**
 * Tools whose results can change what the terminal checks remove:
 * - source lookups: when every execution is a failed lookup, the failed-lookup
 *   boundary replaces the whole answer;
 * - validate_json: its receipts decide JSON validation claims;
 * - certification tools: their receipts decide completion/credential claims.
 */
function isCheckAffectingTool(name: string): boolean {
  return SOURCE_LOOKUP_TOOL_NAMES.has(name) || name === 'validate_json' || CERTIFICATION_TOOLS.has(name);
}

/**
 * Whether text from a provider invocation offered `toolNames` may be spoken
 * while it streams. A sentence spoken before a check-affecting tool runs would
 * be checked against results that do not exist yet, so such an invocation's
 * text is held until a later iteration (or the terminal) releases it with
 * those results known. A check-affecting tool is settled once it can no longer
 * change the checks: a lookup once any tool in the turn has succeeded (the
 * failed-lookup boundary then cannot fire), validate_json and certification
 * tools once they have run. Typically the post-tool answer streams and the
 * spoken filler covers the lookup.
 */
export function invocationMayStream(
  toolNames: Iterable<string>,
  executions: ReadonlyArray<{ tool_name: string; is_error: boolean }>,
): boolean {
  const anySuccess = executions.some((execution) => !execution.is_error);
  for (const name of toolNames) {
    if (!isCheckAffectingTool(name)) continue;
    if (name !== 'validate_json' && !CERTIFICATION_TOOLS.has(name)) {
      if (!anySuccess) return false; // A lookup: settled by any success.
      continue;
    }
    if (!executions.some((execution) => execution.tool_name === name)) return false;
  }
  return true;
}

/** Abbreviations whose period never ends a sentence, whatever follows. */
const NEVER_TERMINAL_ABBREVIATIONS = new Set([
  'e.g', 'i.e', 'vs', 'mr', 'mrs', 'ms', 'dr', 'prof', 'st', 'cf', 'approx', 'incl', 'dept', 'fig',
]);

/**
 * Abbreviations that usually sit mid-sentence but can end one ("…and so on,
 * etc. Next"). They end a sentence only when an uppercase letter follows.
 */
const CONDITIONAL_ABBREVIATIONS = new Set([
  'etc', 'inc', 'ltd', 'co', 'corp', 'jr', 'sr', 'a.m', 'p.m', 'u.s', 'u.k', 'e.u', 'al',
]);

const CLOSING_PUNCTUATION = new Set([')', ']', '"', "'", '”', '’', '*', '_']);

function isWhitespace(char: string | undefined): boolean {
  return char !== undefined && /\s/.test(char);
}

function isLowercaseLetter(char: string | undefined): boolean {
  return char !== undefined && /\p{Ll}/u.test(char);
}

function isUppercaseLetter(char: string | undefined): boolean {
  return char !== undefined && /\p{Lu}/u.test(char);
}

/** The word immediately before `index` (exclusive), without leading punctuation. */
function wordBefore(text: string, index: number): string {
  let start = index;
  while (start > 0 && !isWhitespace(text[start - 1])) start--;
  return text.slice(start, index).replace(/^[("'“‘*_[]+/, '');
}

/** True when the token before a period is a list marker at the start of a line ("1." / "a."). */
function isListMarker(text: string, periodIndex: number): boolean {
  let start = periodIndex;
  while (start > 0 && /[0-9A-Za-z]/.test(text[start - 1]!)) start--;
  const marker = text.slice(start, periodIndex);
  if (!/^(?:\d{1,3}|[A-Za-z])$/.test(marker)) return false;
  let lineStart = start;
  while (lineStart > 0 && (text[lineStart - 1] === ' ' || text[lineStart - 1] === '\t')) lineStart--;
  return lineStart === 0 || text[lineStart - 1] === '\n';
}

function isPeriodSentenceEnd(text: string, periodIndex: number, nextChar: string): boolean {
  // Ellipses and abbreviations followed by lowercase continue the sentence.
  if (isLowercaseLetter(nextChar)) return false;
  if (isListMarker(text, periodIndex)) return false;
  const raw = wordBefore(text, periodIndex);
  const word = raw.toLowerCase();
  if (NEVER_TERMINAL_ABBREVIATIONS.has(word)) return false;
  if (CONDITIONAL_ABBREVIATIONS.has(word)) return isUppercaseLetter(nextChar);
  // "No. 5" is a number reference; "No. That's not right." ends a sentence.
  if (word === 'no') return !/\d/.test(nextChar);
  // A single uppercase initial ("J. Smith") continues the sentence.
  if (/^\p{Lu}$/u.test(raw) && raw !== 'I' && isUppercaseLetter(nextChar)) return false;
  return true;
}

/**
 * Return the offsets just past each confirmed sentence boundary in `text`,
 * scanning from `from`. An offset covers the terminator, any closing quote or
 * bracket, and the whitespace after it, so the next sentence starts there.
 *
 * A boundary is confirmed only once the first character of the next sentence
 * has arrived, because that character decides abbreviations, decimals and
 * ellipses. Text after the last offset is an unconfirmed tail.
 *
 * Boundaries are:
 * - `.`, `!` or `?` followed directly by whitespace and then a character
 *   that starts a sentence (after a closing quote or bracket, only when the
 *   whitespace holds a line break, matching the terminal checks' splits);
 * - a line break followed by more text (list items, paragraphs).
 *
 * Periods inside tokens ("3.3", "$1.50", "adcontextprotocol.org/docs") never
 * end a sentence because no whitespace follows them.
 */
export function findSentenceBoundaries(text: string, from = 0): number[] {
  const boundaries: number[] = [];
  let index = from;
  while (index < text.length) {
    const char = text[index]!;
    if (char === '\n') {
      let end = index;
      while (end < text.length && isWhitespace(text[end])) end++;
      if (end >= text.length) break; // Next sentence not yet known.
      if (text.slice(0, index).trim()) boundaries.push(end);
      index = end;
      continue;
    }
    if (char !== '.' && char !== '!' && char !== '?') {
      index++;
      continue;
    }
    let close = index + 1;
    // Collapse runs of terminators ("?!", "...") into one boundary candidate.
    while (close < text.length && (text[close] === '.' || text[close] === '!' || text[close] === '?')) close++;
    const periodsOnly = /^\.+$/.test(text.slice(index, close));
    const runEnd = close;
    while (close < text.length && CLOSING_PUNCTUATION.has(text[close]!)) close++;
    if (close >= text.length) break; // Terminator at the end: wait for more text.
    if (!isWhitespace(text[close])) {
      index = close;
      continue;
    }
    let end = close;
    while (end < text.length && isWhitespace(text[end])) end++;
    if (end >= text.length) break; // Next sentence not yet known.
    // The terminal checks split prose only right after [.!?] + whitespace or
    // at a line break. A boundary after a closing quote/bracket/emphasis
    // ('yes.** Next') is not one of their split points, so releasing there
    // could speak a sentence they later judge together with the next one.
    const alignedWithChecks = close === runEnd || text.slice(close, end).includes('\n');
    if (alignedWithChecks && (!periodsOnly || isPeriodSentenceEnd(text, index, text[end]!))) boundaries.push(end);
    index = end;
  }
  return boundaries;
}

/**
 * Bridges the provider's synchronous delta callback into the stream
 * generator: chunks released while a provider call is in flight are yielded
 * immediately instead of waiting for the call to finish.
 */
export class ReleasedTextPump {
  private readonly ready: string[] = [];
  private wake: (() => void) | null = null;

  push(chunks: readonly string[]): void {
    if (chunks.length === 0) return;
    this.ready.push(...chunks);
    this.notify();
  }

  /** Yield released chunks until `pending` settles, then return its value. */
  async *drain<T>(pending: Promise<T>): AsyncGenerator<{ type: 'text'; text: string; incremental: true }, T> {
    const state: { outcome?: { ok: true; value: T } | { ok: false; error: unknown } } = {};
    pending.then(
      (value) => { state.outcome = { ok: true, value }; this.notify(); },
      (error: unknown) => { state.outcome = { ok: false, error }; this.notify(); },
    );
    while (true) {
      // Chunks released before a failure are yielded too: the releaser has
      // already counted them as spoken, and the caller reconciles from that.
      while (this.ready.length > 0) yield { type: 'text', text: this.ready.shift()!, incremental: true };
      const outcome = state.outcome;
      if (outcome) {
        if (!outcome.ok) throw outcome.error;
        return outcome.value;
      }
      await new Promise<void>((resolve) => { this.wake = resolve; });
    }
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }
}

/** An unterminated code fence must not be split: its content is data, not prose. */
function hasOpenCodeFence(text: string): boolean {
  return ((text.match(/```/g) ?? []).length % 2) === 1;
}

export interface SentenceReleaseGateResult {
  /** The terminal pipeline's output for the whole raw prefix. */
  text: string;
  /**
   * True when the pipeline only stripped ritual phrases. Any replacement,
   * scrub, empty-response fallback or length cap makes this false.
   */
  clean: boolean;
}

/** Why the releaser stopped releasing for the rest of the turn. */
export type SentenceReleaseHaltReason =
  | 'pipeline_rewrite'
  | 'prefix_mismatch'
  | 'provider_text_mismatch'
  | 'dropped_iteration_text';

/**
 * Tracks one logical voice turn. The caller feeds raw provider text through
 * {@link appendIterationText}; the releaser returns chunks safe to speak now.
 *
 * Offsets are relative to the raw logical transcript the caller builds
 * (`logicalText` in the client), so the caller can recover the unreleased raw
 * remainder at the terminal boundary.
 */
export class SentenceReleaser {
  private releasedText = '';
  private releasedRawLength = 0;
  private iterationBase = '';
  private iterationRaw = '';
  private scanFrom = 0;
  private lastBlock: number | null = null;
  private haltReason: SentenceReleaseHaltReason | null = null;
  private releasedInIteration = false;
  private holding = false;

  /**
   * `gate` receives the whole raw prefix and the part of it not yet spoken.
   * It must return clean only when speaking that part can never be undone by
   * the terminal pipeline, whatever text or tool results follow.
   */
  constructor(private readonly gate: (rawPrefix: string, unreleasedRaw: string) => SentenceReleaseGateResult) {}

  /** Text spoken so far, exactly as released. */
  get released(): string {
    return this.releasedText;
  }

  /** Length of the raw logical prefix whose pipeline output was released. */
  get releasedRawOffset(): number {
    return this.releasedRawLength;
  }

  get halted(): SentenceReleaseHaltReason | null {
    return this.haltReason;
  }

  /** Whether any text from the current provider invocation was released. */
  get releasedDuringIteration(): boolean {
    return this.releasedInIteration;
  }

  /** Start a provider invocation whose text will follow `logicalText`. */
  beginIteration(logicalText: string): void {
    this.iterationBase = logicalText;
    this.iterationRaw = '';
    this.scanFrom = 0;
    this.lastBlock = null;
    this.releasedInIteration = false;
    this.holding = false;
  }

  /**
   * Hold (accumulate without speaking) the current invocation's text. Held
   * text is released later, through the gate, once a following iteration or
   * the terminal answer knows the tool results that could change it.
   */
  setHold(hold: boolean): void {
    this.holding = hold;
  }

  /**
   * Discard an invocation attempt that failed before acceptance. Only valid
   * when nothing from it was released; the caller must not retry otherwise.
   */
  discardIteration(): void {
    this.iterationRaw = '';
    this.scanFrom = 0;
    this.lastBlock = null;
  }

  /**
   * Feed one provider text delta. `block` identifies the provider text block;
   * a change of block inserts the same blank-line separator the client uses
   * when it joins an accepted turn's text blocks.
   */
  appendIterationText(block: number, text: string): string[] {
    if (this.lastBlock !== null && block !== this.lastBlock) this.iterationRaw += '\n\n';
    this.lastBlock = block;
    this.iterationRaw += text;
    if (this.haltReason || this.holding) return [];
    const boundaries = findSentenceBoundaries(this.iterationRaw, this.scanFrom);
    const chunks: string[] = [];
    for (const boundary of boundaries) {
      this.scanFrom = boundary;
      const chunk = this.releaseThrough(this.iterationBase + this.iterationRaw.slice(0, boundary));
      if (chunk) chunks.push(chunk);
      if (this.haltReason) break;
    }
    return chunks;
  }

  /**
   * Reconcile an accepted response with the streamed deltas. `iterationText`
   * is the authoritative joined text of the accepted turn.
   */
  acceptIteration(iterationText: string): void {
    if (this.iterationRaw === iterationText || !this.releasedInIteration) {
      this.iterationRaw = iterationText;
      return;
    }
    // Released text must be a prefix of what the provider finally accepted.
    const releasedFromIteration = this.releasedRawLength - this.iterationBase.length;
    if (!iterationText.startsWith(this.iterationRaw.slice(0, releasedFromIteration))) {
      // What was spoken no longer lines up with the accepted text. Treat the
      // whole accepted iteration as covered so the terminal remainder never
      // repeats any of it; the transcript stays exactly what was heard.
      this.releasedRawLength = this.iterationBase.length + iterationText.length;
      this.halt('provider_text_mismatch');
    }
    this.iterationRaw = iterationText;
  }

  /**
   * Release the completed iteration's trailing segment. Used before tools run:
   * the model finished speaking for this iteration, so its last sentence (or
   * fragment) is complete even without a following character.
   */
  flushCompletedIteration(logicalText: string): string[] {
    if (this.haltReason || this.holding) return [];
    const chunk = this.releaseThrough(logicalText);
    return chunk ? [chunk] : [];
  }

  /**
   * The accepted iteration's text will not join the transcript (a provider
   * continuation or empty-response recovery). Anything spoken from it is now
   * orphaned, so stop streaming; the caller reconciles at the terminal.
   */
  dropIteration(logicalText: string): void {
    if (this.releasedRawLength > logicalText.length) {
      this.releasedRawLength = logicalText.length;
      this.halt('dropped_iteration_text');
    }
  }

  /**
   * Split the terminal answer into what is still to be spoken and the text
   * the transcript must store, so the two can never differ.
   *
   * - Nothing released: deliver the terminal text unchanged (today's path).
   * - The terminal text extends what was spoken (ignoring the spoken text's
   *   trailing whitespace, which the terminal pipeline may trim): speak the
   *   rest; the transcript is spoken + rest.
   * - Otherwise (a whole-answer check rewrote text that was already spoken):
   *   run the pipeline over the unreleased raw remainder only, speak that, and
   *   store spoken + remainder.
   */
  reconcileTerminal(
    terminalText: string,
    logicalRaw: string,
    finalizeRemainder: (rawRemainder: string, spoken: string) => string,
  ): { remainder: string; transcript: string; diverged: boolean } {
    const spoken = this.releasedText;
    if (!spoken) return { remainder: terminalText, transcript: terminalText, diverged: false };
    const spokenCore = spoken.trimEnd();
    if (terminalText.startsWith(spokenCore)) {
      let remainder = terminalText.slice(spokenCore.length);
      // The spoken whitespace already separates; do not double a space.
      if (spoken.length > spokenCore.length) remainder = remainder.replace(/^[ \t]+/, '');
      return { remainder, transcript: spoken + remainder, diverged: false };
    }
    const heldRaw = logicalRaw.slice(this.releasedRawLength);
    let remainder = heldRaw.trim() ? finalizeRemainder(heldRaw, spoken) : '';
    if (remainder && !/^\s/.test(remainder)) {
      // Keep the raw separator (a paragraph break after a tool round, say).
      const separator = /^\s*/.exec(heldRaw)![0];
      remainder = (separator || (/\s$/.test(spoken) ? '' : ' ')) + remainder;
    }
    return { remainder, transcript: spoken + remainder, diverged: true };
  }

  private halt(reason: SentenceReleaseHaltReason): void {
    if (!this.haltReason) this.haltReason = reason;
  }

  private releaseThrough(rawPrefix: string): string | null {
    if (this.haltReason || rawPrefix.length <= this.releasedRawLength) return null;
    if (hasOpenCodeFence(rawPrefix)) return null;
    const gated = this.gate(rawPrefix, rawPrefix.slice(this.releasedRawLength));
    if (!gated.clean) {
      this.halt('pipeline_rewrite');
      return null;
    }
    if (!gated.text.startsWith(this.releasedText)) {
      this.halt('prefix_mismatch');
      return null;
    }
    const chunk = gated.text.slice(this.releasedText.length);
    // Whitespace alone is not worth speaking, and must not advance the raw
    // offset past text a later recovery may discard.
    if (!chunk.trim()) return null;
    this.releasedText = gated.text;
    this.releasedRawLength = rawPrefix.length;
    this.releasedInIteration = true;
    return chunk;
  }
}
