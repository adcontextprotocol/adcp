import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

// The member directory's agent modal used to ask the agent live (through
// /api/public/agent-publishers) for its publishers. An agent gateway that
// answered with an HTML error page broke the section, and a successful live
// answer (`properties`) never matched the `publishers` the page read. The
// section now reads AgenticAdvertising.org's directory index, as the registry
// agents page does.
const membersHtml = readFileSync(new URL('../../public/members.html', import.meta.url), 'utf8');

const source = membersHtml.match(
  /async function fetchIndexedPublishers\(url\) \{[\s\S]*?\n    \}\n\n    async function loadAgentPublishers\(url\) \{[\s\S]*?\n    \}\n\n    function renderPublisherCards\(publishers, truncated\) \{[\s\S]*?\n    \}\n/,
)?.[0];

type Loaded = {
  fetchIndexedPublishers: (url: string) => Promise<{ publishers: Array<{ publisher_domain: string }>; truncated: boolean }>;
  loadAgentPublishers: (url: string) => Promise<void>;
};

function load(fetchImpl: (url: string) => Promise<Response>) {
  const container = { innerHTML: 'Loading publishers...' };
  const documentStub = {
    getElementById: (id: string) => (id === 'agent-publishers-container' ? container : null),
  };
  const escapeHtml = (value: unknown) =>
    String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const consoleStub = { error: vi.fn() };
  const loaded = new Function(
    'fetch', 'document', 'escapeHtml', 'console',
    `${source}; return { fetchIndexedPublishers, loadAgentPublishers };`,
  )(fetchImpl, documentStub, escapeHtml, consoleStub) as Loaded;
  return { ...loaded, container, consoleStub };
}

const AGENT = 'https://sales.example/mcp';
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const html = (status: number) =>
  new Response('<!DOCTYPE html><html><body>Bad gateway</body></html>', {
    status,
    headers: { 'Content-Type': 'text/html' },
  });

describe('member directory agent publishers', () => {
  it('reads the directory index, not a live call to the agent', () => {
    expect(source).toBeDefined();
    expect(membersHtml).not.toContain('/api/public/agent-publishers');
  });

  it('asks the directory index for the agent and renders the indexed publishers', async () => {
    const fetchMock = vi.fn(async () =>
      json(200, {
        agent_url: AGENT,
        publishers: [
          { publisher_domain: 'news.example', properties_authorized: 3, property_count: 3, properties_total: 3, status: 'authorized' },
          { publisher_domain: 'sports.example', properties_authorized: 0, property_count: 0, properties_total: 0, status: 'authorized' },
        ],
        next_cursor: null,
      }));
    const { loadAgentPublishers, container } = load(fetchMock);

    await loadAgentPublishers(AGENT);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      `/v1/agents/${encodeURIComponent(AGENT)}/publishers?status=authorized&limit=1000`,
    );
    expect(container.innerHTML).toContain('news.example');
    expect(container.innerHTML).toContain('3 properties');
    expect(container.innerHTML).toContain('sports.example');
    expect(container.innerHTML).not.toContain('Unable to load publishers');
  });

  it('treats a never-indexed agent (404) as no publishers, not a failure', async () => {
    const { loadAgentPublishers, container, consoleStub } = load(async () =>
      json(404, { error: 'Agent has never been indexed by this directory' }));

    await loadAgentPublishers(AGENT);

    expect(container.innerHTML).toContain('No authorized publishers found.');
    expect(consoleStub.error).not.toHaveBeenCalled();
  });

  it('does not JSON.parse an HTML error page and shows a clear unavailable state', async () => {
    const { fetchIndexedPublishers, loadAgentPublishers, container } = load(async () => html(502));

    await expect(fetchIndexedPublishers(AGENT)).rejects.toThrow('Publisher directory unavailable (502)');
    await expect(fetchIndexedPublishers(AGENT)).rejects.not.toThrow(/Unexpected token|is not valid JSON/);

    await loadAgentPublishers(AGENT);
    expect(container.innerHTML).toContain('Unable to load publishers.');
  });

  it('shows the unavailable state on a 5xx JSON error rather than an empty list', async () => {
    const { loadAgentPublishers, container } = load(async () => json(503, { error: 'Directory unavailable' }));

    await loadAgentPublishers(AGENT);

    expect(container.innerHTML).toContain('Unable to load publishers.');
    expect(container.innerHTML).not.toContain('No authorized publishers found.');
  });

  it('escapes publisher domains from the index', async () => {
    const { loadAgentPublishers, container } = load(async () =>
      json(200, { publishers: [{ publisher_domain: '<img src=x onerror=alert(1)>', properties_authorized: 1 }], next_cursor: null }));

    await loadAgentPublishers(AGENT);

    expect(container.innerHTML).not.toContain('<img');
    expect(container.innerHTML).toContain('&lt;img');
  });

  it('marks the overflow count as a lower bound when the directory truncated the list', async () => {
    const publishers = Array.from({ length: 10 }, (_, i) => ({ publisher_domain: `p${i}.example`, properties_authorized: 1 }));
    const { loadAgentPublishers, container } = load(async () => json(200, { publishers, next_cursor: 'abc' }));

    await loadAgentPublishers(AGENT);

    expect(container.innerHTML).toContain('+ 2+ more publishers');
  });
});
