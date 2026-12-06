/**
 * Source-bound facts: what a specific repository contains, which repository
 * or pipeline builds, hosts, or deploys a page, and who a named person is or
 * works for. None of these can be answered from model memory. They are known
 * only from a lookup made in the current turn.
 *
 * This module has two deterministic seams:
 *
 * 1. `requiresSourceGrounding` classifies a Slack message (and its recent
 *    thread) so tool selection keeps the read-only `knowledge` domain
 *    (search_docs, get_doc, search_repos) on any routed response. Misses fall
 *    back to the router's choice; false positives only add read-only lookup
 *    tools.
 * 2. `enforceUnverifiedPersonClaims` is a delivery backstop. It replaces a
 *    sentence asserting the employer or role of a person the conversation
 *    asked about when nothing Addie can see this turn mentions that person.
 */
import type { ToolExecution } from './model-providers/tool-orchestration.js';
import { loadRules } from './rules/index.js';

// ---------------------------------------------------------------------------
// Tool-surface classifier
// ---------------------------------------------------------------------------

const REPOSITORY_TERMS =
  /\b(?:repo|repos|repository|repositories|github|gitlab|bitbucket|monorepo|codebase|source code|submodules?|pull requests?|commits?)\b|\.gitmodules\b/;
const PIPELINE_TERMS =
  /\b(?:build pipeline|ci\/cd|ci pipeline|github actions|github pages|jekyll|amplify|netlify|vercel|redeploy(?:ed|s)?|deploy(?:ed|s|ing|ment|ments)?|rebuil(?:t|ds?)|preview builds?|staging (?:site|build|server|url)|hosted|hosting)\b/;
const CODE_HOST_URL =
  /\b(?:github\.com|gitlab\.com|bitbucket\.org|[a-z0-9-]+\.github\.io|[a-z0-9.-]+\.amplifyapp\.com|[a-z0-9-]+\.netlify\.app|[a-z0-9-]+\.vercel\.app|[a-z0-9-]+\.pages\.dev)\b/;
const URL = /https?:\/\/[^\s<>|]+/;
const OWNERSHIP_QUESTION =
  /\b(?:which|what|who)\b[^?\n]{0,80}\b(?:controls?|owns?|maintains?|builds?|generates?|hosts?|runs?|updates?|publishes?|serves?)\b/;
// "who is Nick Kua", "who's @someone". Excludes role, event, and pronoun
// phrasings ("who is the chair", "who is responsible", "who is coming").
const PERSON_IDENTITY =
  /\bwho(?:'s|\s+is|\s+was|\s+are)\s+(?:<@[a-z0-9]+>|@[a-z0-9._-]+|(?!(?:the|a|an|this|that|it|responsible|in|going|coming|attending|registered|signed|on|my|our|your|their|best|available|able|leading|running)\b)[a-z][a-z'.-]+\s+[a-z][a-z'.-]+)/;

/** How many recent thread lines can keep a follow-up grounded. */
const MAX_THREAD_LINES_FOR_GROUNDING = 6;

function normalize(text: string): string {
  return text.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
}

function isSourceBoundText(raw: string): boolean {
  const text = normalize(raw);
  if (REPOSITORY_TERMS.test(text) || PIPELINE_TERMS.test(text) || CODE_HOST_URL.test(text)) return true;
  if (PERSON_IDENTITY.test(text)) return true;
  return URL.test(text) && OWNERSHIP_QUESTION.test(text);
}

/**
 * True when the message, or one of its most recent thread lines, asks about
 * repository contents, a build, deploy, or hosting pipeline, which project
 * controls a URL, or who a named person is. Callers use this only to add the
 * read-only knowledge domain to a response that is already happening; it never
 * decides whether Addie responds.
 */
export function requiresSourceGrounding(
  message: string,
  threadMessages: readonly string[] = [],
): boolean {
  if (isSourceBoundText(message)) return true;
  return threadMessages.slice(-MAX_THREAD_LINES_FOR_GROUNDING).some(isSourceBoundText);
}

// ---------------------------------------------------------------------------
// Delivery backstop: unverified employer or role claims about a named person
// ---------------------------------------------------------------------------

const NAME_TOKEN = "[A-Z][a-z]+(?:['’-][A-Za-z]+)*";
const PERSON_NAME = new RegExp(`\\b(${NAME_TOKEN}(?:\\s+${NAME_TOKEN}){1,2})\\b`, 'g');
const ROLE =
  '(?:engineer|developer|maintainer|contributor|founder|co-?founder|ceo|cto|cpo|coo|cmo|vp|vice\\s+president|president|director|manager|lead|head|architect|employee|researcher|scientist|consultant|executive|analyst|chair)';
/** Matched against the text immediately after a name. Case-insensitive on purpose. */
const AFFILIATION_AFTER_NAME = new RegExp(
  '^\\s*,?\\s*(?:'
    + `(?:is|was|has\\s+been|is\\s+currently)\\s+(?:(?:an?|the|one\\s+of\\s+the)\\s+)?(?:[\\w&'’-]+\\s+){0,4}?${ROLE}s?\\b[^.!?\\n]{0,80}?\\b(?:at|with|for|of|from)\\s+\\S`
    + '|(?:works|worked|is\\s+working)\\s+(?:at|for|with)\\s+\\S'
    + '|(?:is|was)\\s+(?:employed\\s+(?:at|by)|based\\s+at)\\s+\\S'
    + ')',
  'i',
);

export const UNVERIFIED_PERSON_CLAIM_REASON = 'Unverified person affiliation';

export function unverifiedPersonClaimText(name: string): string {
  return `I can't verify who ${name} is or where they work from the sources I can check here.`;
}

let rulesCorpusLower: string | null = null;
function rulesCorpus(): string {
  if (rulesCorpusLower === null) {
    try {
      rulesCorpusLower = loadRules().toLowerCase();
    } catch {
      rulesCorpusLower = '';
    }
  }
  return rulesCorpusLower;
}

function surname(name: string): string {
  return name.trim().split(/\s+/).at(-1)!.toLowerCase().replace(/’/g, "'");
}

/** The first person named in this sentence with an affiliation predicate, if any. */
function affiliationClaimName(sentence: string): string | null {
  for (const match of sentence.matchAll(PERSON_NAME)) {
    const rest = sentence.slice(match.index! + match[0].length);
    if (AFFILIATION_AFTER_NAME.test(rest)) return match[1]!;
  }
  return null;
}

/**
 * Replace each sentence that states the employer or role of a person the
 * conversation asked about, unless something Addie could see this turn names
 * them: a successful tool result, the trusted request context (member
 * profile, Slack thread), or Addie's own rule corpus. A tool call alone is not
 * evidence; the result has to mention the person.
 *
 * People the conversation never mentioned are out of scope here: fictional
 * characters in teaching material and names returned by tools are common and
 * are governed by the prompt rules instead.
 */
export function enforceUnverifiedPersonClaims(
  text: string,
  executions: readonly ToolExecution[],
  conversationContext: string,
  groundingContext = '',
): { text: string; reason: string | null } {
  if (!text) return { text, reason: null };
  const conversation = conversationContext.toLowerCase();
  const evidence = [
    ...executions.filter((execution) => !execution.is_error).map((execution) => execution.result),
    groundingContext,
  ].join('\n').toLowerCase();

  const isUnverified = (name: string) => {
    const lower = name.toLowerCase();
    if (!conversation.includes(lower)) return false;
    const last = surname(name);
    if (last.length < 2) return false;
    const mentioned = new RegExp(`\\b${last.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
    return !mentioned.test(evidence) && !rulesCorpus().includes(lower);
  };

  // Fenced code is data, never an assertion.
  const blocks = text.split(/(```[\s\S]*?```)/g);
  const replacedNames = new Set<string>();
  let changed = false;
  for (let i = 0; i < blocks.length; i += 2) {
    const parts = blocks[i]!.split(/((?<=[.!?])\s+|\n+)/);
    const output: string[] = [];
    let dropSeparator = false;
    for (let j = 0; j < parts.length; j++) {
      const part = parts[j]!;
      if (j % 2 === 1) {
        if (!dropSeparator) output.push(part);
        dropSeparator = false;
        continue;
      }
      const plain = part.replace(/\[([^\]\n]*)\]\([^)\s]+\)/g, '$1').replace(/[*_`]/g, '');
      const name = affiliationClaimName(plain);
      if (!name || !isUnverified(name)) { output.push(part); continue; }
      changed = true;
      const key = name.toLowerCase();
      if (replacedNames.has(key)) {
        // One disclaimer per person; drop repeats along with their separator.
        dropSeparator = true;
        continue;
      }
      replacedNames.add(key);
      output.push(unverifiedPersonClaimText(name));
    }
    blocks[i] = output.join('');
  }
  if (!changed) return { text, reason: null };
  return { text: blocks.join('').trim(), reason: UNVERIFIED_PERSON_CLAIM_REASON };
}
