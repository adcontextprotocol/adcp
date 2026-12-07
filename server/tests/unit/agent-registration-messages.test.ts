import { describe, expect, it } from 'vitest';
import {
  AGENT_URL_QUERY_OR_FRAGMENT_MESSAGE,
  LINKED_DOMAINS_URL,
  buildUnverifiedHostnameMessage,
} from '../../src/services/agent-hostname-verification.js';

// These strings are returned verbatim by POST /api/me/agents and by Addie's
// save_agent tool. Each must name the failed prerequisite and the fix, not
// only the refusal.
describe('agent registration recovery messages', () => {
  it('points an unverified hostname at the self-service Linked Domains flow', () => {
    const msg = buildUnverifiedHostnameMessage({
      ok: false,
      reason: 'hostname_not_in_verified_domains',
      agent_hostname: 'agent.vendor.example',
      verified_domains: ['acme.example'],
    });
    expect(msg).toContain('agent.vendor.example');
    expect(msg).toContain('acme.example');
    expect(msg).toContain(LINKED_DOMAINS_URL);
    expect(msg).toContain('DNS TXT');
    expect(msg).toContain('owner or admin');
    expect(msg).not.toContain('Settings → Organization');
  });

  it('tells an org with no verified domains how to verify one', () => {
    const msg = buildUnverifiedHostnameMessage({
      ok: false,
      reason: 'no_verified_domains',
      agent_hostname: 'agent.acme.example',
      verified_domains: [],
    });
    expect(msg).toContain('no verified domains');
    expect(msg).toContain('agent.acme.example');
    expect(msg).toContain(LINKED_DOMAINS_URL);
    expect(msg).not.toContain('Settings → Organization');
  });

  it('explains how to fix a URL with a query string or fragment', () => {
    expect(LINKED_DOMAINS_URL).toBe('https://agenticadvertising.org/member-profile#linked-domains-section');
    expect(AGENT_URL_QUERY_OR_FRAGMENT_MESSAGE).toContain('query string');
    expect(AGENT_URL_QUERY_OR_FRAGMENT_MESSAGE).toContain('fragment');
    expect(AGENT_URL_QUERY_OR_FRAGMENT_MESSAGE).toContain('https://agent.example.com/mcp');
    expect(AGENT_URL_QUERY_OR_FRAGMENT_MESSAGE).toContain('auth');
  });
});
