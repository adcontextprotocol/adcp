import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BEHAVIOR_SECTION_TOOL_SETS,
  invalidateRulesCache,
  loadScopedRules,
} from '../../../src/addie/rules/index.js';
import { getToolsForSets } from '../../../src/addie/tool-sets.js';
import { ADDIE_TOOL_NAMES } from '../../../src/addie/generated/tool-catalog.generated.js';

const here = dirname(fileURLToPath(import.meta.url));
const RULES_DIR = join(here, '../../../src/addie/rules');
const INVENTORY_PATH = join(here, '../../../src/addie/generated/tool-surface-inventory.generated.json');

const CATALOG_TOOLS = new Set<string>(ADDIE_TOOL_NAMES);
const TOOL_TOKEN = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;

/**
 * Behaviour sections may name a catalog tool outside their own tool sets only
 * when the prose is conditional on the tool appearing in the request catalog,
 * or names it to say it is NOT needed. Every entry needs a reason so the list
 * stays a decision record rather than a mute button.
 */
const SECTION_TOOL_ALLOWLIST: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'Meeting Attendance and Calendar': {
    search_members: 'Fallback lookup for a missing email; only used when the directory tool is also routed.',
  },
  'Honest Reporting After Search': {
    evaluate_agent_quality: 'Quoted as an example sentence of honest reporting, not an instruction to call it.',
  },
  'Building and Testing Agents': {
    save_agent: 'Named to say buyer agents do NOT need it.',
  },
};

function behaviourSections(): Array<{ heading: string; body: string }> {
  const content = readFileSync(join(RULES_DIR, 'behaviors.md'), 'utf8');
  return content.split(/(?=^## )/gm).slice(1).map((section) => ({
    heading: section.match(/^## ([^\n]+)$/m)?.[1] ?? '',
    body: section,
  }));
}

function namedCatalogTools(text: string): string[] {
  return [...new Set(text.match(TOOL_TOKEN) ?? [])].filter((token) => CATALOG_TOOLS.has(token)).sort();
}

describe('Addie rule tool scoping', () => {
  it('every scoped behaviour section can call the catalog tools it names', () => {
    const violations: string[] = [];
    for (const { heading, body } of behaviourSections()) {
      const toolSets = BEHAVIOR_SECTION_TOOL_SETS[heading];
      // Global sections load on every route and phrase tool use as
      // conditional on the request catalog; reachability is checked below.
      if (toolSets === null || toolSets === undefined) continue;
      const reachable = new Set([
        ...getToolsForSets([...toolSets], false, false),
        ...getToolsForSets([...toolSets], true, false),
      ]);
      const allowed = SECTION_TOOL_ALLOWLIST[heading] ?? {};
      for (const tool of namedCatalogTools(body)) {
        if (!reachable.has(tool) && !Object.prototype.hasOwnProperty.call(allowed, tool)) {
          violations.push(`${heading}: ${tool} is not in [${toolSets.join(', ')}]`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps the allowlist free of stale entries', () => {
    const stale: string[] = [];
    const sections = new Map(behaviourSections().map(({ heading, body }) => [heading, body]));
    for (const [heading, tools] of Object.entries(SECTION_TOOL_ALLOWLIST)) {
      const body = sections.get(heading);
      if (body === undefined) {
        stale.push(`${heading}: section no longer exists`);
        continue;
      }
      const named = new Set(namedCatalogTools(body));
      const toolSets = BEHAVIOR_SECTION_TOOL_SETS[heading] ?? [];
      const reachable = new Set(getToolsForSets([...toolSets], true, false));
      for (const tool of Object.keys(tools)) {
        if (!named.has(tool)) stale.push(`${heading}: ${tool} is no longer named`);
        else if (reachable.has(tool)) stale.push(`${heading}: ${tool} is now in the section's tool sets`);
      }
    }
    expect(stale).toEqual([]);
  });

  it('every catalog tool named anywhere in the rules is reachable in at least one profile', () => {
    const inventory = JSON.parse(readFileSync(INVENTORY_PATH, 'utf8')) as {
      profiles: Array<{ ordered_tool_names: string[] }>;
    };
    const reachable = new Set(inventory.profiles.flatMap((profile) => profile.ordered_tool_names));
    const unreachable: string[] = [];
    for (const file of readdirSync(RULES_DIR).filter((name) => name.endsWith('.md')).sort()) {
      for (const tool of namedCatalogTools(readFileSync(join(RULES_DIR, file), 'utf8'))) {
        if (!reachable.has(tool)) unreachable.push(`${file}: ${tool}`);
      }
    }
    expect(unreachable).toEqual([]);
  });
});

describe('Addie agent registration rule routing', () => {
  it('loads the registration intake on the routes that can call save_agent', () => {
    invalidateRulesCache();
    // The web registration intake pins this exact plan (routes/addie-chat.ts).
    const intake = loadScopedRules(['adcp_agent_management', 'knowledge']);
    expect(intake).toContain('## Registering an Agent in the AgenticAdvertising.org Registry');
    expect(intake).toContain('**Never re-ask.**');
    expect(intake).toContain('**Never echo secrets.**');
    expect(intake).toContain('member-profile#linked-domains-section');

    const registryChecksOnly = loadScopedRules(['agent_registry']);
    expect(registryChecksOnly).not.toContain('## Registering an Agent in the AgenticAdvertising.org Registry');

    const storyboards = loadScopedRules(['agent_storyboards']);
    expect(storyboards).toContain('## Building and Testing Agents');
    expect(storyboards).toContain('recommend_storyboards');
  });
});
