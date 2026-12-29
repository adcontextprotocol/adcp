/**
 * Verify that an agent URL's hostname is owned by the registering org.
 *
 * MVP of #4499 (registration-time hostname verification). Catches the
 * escalation-#340 failure mode: an org registering an agent on a domain
 * it does not own (Adzymic claiming `adcp-mcp.celtra.com`). The check
 * compares the agent URL's hostname against `organization_domains` rows
 * marked `verified = true` for the caller's org. A match is exact-or-
 * subdomain: `apx.foo.example.com` matches a verified `foo.example.com`
 * or `example.com`; `evil.example.org` does NOT match `example.com`.
 *
 * **Only verified domains count.** An earlier MVP iteration fell back
 * to `organizations.email_domain` when an org had no verified-domain
 * rows. The security review on #4648 surfaced that `email_domain` is
 * not a trustworthy claim: `/api/me/brand-claim/issue` lets a member
 * ask WorkOS to register any domain (e.g. `celtra.com`), WorkOS
 * accepts the create in DNS-pending state, and the `organization.updated`
 * webhook writes `email_domain` from that unverified row when it's
 * first/primary. An attacker org with no verified domains could
 * therefore claim someone else's domain and pass the soft-pass — the
 * exact escalation-#340 shape. The fallback is removed: when the org
 * has zero verified-domain rows the gate rejects, regardless of what
 * `email_domain` says. Personal workspaces and orgs that haven't
 * completed WorkOS domain verification must go through Linked Domains
 * (or have an admin register on their behalf) first.
 *
 * What this does NOT yet do (later phases of #4499):
 *   - adagents.json delegation: agent's domain explicitly lists this org
 *     in its `authorized_agents`, so a third party can register on the
 *     brand's behalf without owning the domain.
 *   - DNS TXT challenge: caller proves control via a one-time token.
 *
 * Callers that need cross-org registration today must add the agent's
 * domain to their `organization_domains` (Linked Domains UI / WorkOS
 * domain verification) or have an AAO admin register it for them.
 */

import { getPool } from '../db/client.js';
import { AAO_HOST } from '../config/aao.js';
import { createLogger } from '../logger.js';

const logger = createLogger('agent-hostname-verification');

/**
 * Where an org owner or admin self-verifies a domain: the Linked Domains
 * section of the member profile issues a WorkOS DNS TXT challenge and flips
 * `organization_domains.verified` once the record resolves.
 */
export const LINKED_DOMAINS_URL = `https://${AAO_HOST}/member-profile#linked-domains-section`;

/**
 * Shared recovery copy for agent URLs carrying a query string or fragment.
 * The REST route and Addie's `save_agent` both reject them; keeping one
 * string stops the two surfaces from drifting into an unexplained refusal.
 */
export const AGENT_URL_QUERY_OR_FRAGMENT_MESSAGE =
  'Agent URL must not contain a query string (?...) or fragment (#...). ' +
  'The registry identifies an agent by its endpoint URL, so register the clean ' +
  'endpoint, for example https://agent.example.com/mcp. Send credentials through ' +
  "the agent's auth settings, not URL parameters.";

export type AgentHostnameVerification =
  | { ok: true; verified_domain: string; agent_hostname: string }
  | {
      ok: false;
      reason:
        | 'invalid_url'
        | 'no_verified_domains'
        | 'hostname_not_in_verified_domains';
      agent_hostname: string;
      verified_domains: string[];
    };

/**
 * Fetch the verified-domain list for an org, lowercased. Used as the
 * input to `checkAgentHostnameAgainstDomains` so bulk callers (bulk
 * PUT, POST create) can issue ONE query for N agents instead of N
 * queries. Single-agent paths should call `verifyAgentHostname`
 * directly.
 */
export async function getVerifiedOrgDomains(orgId: string): Promise<string[]> {
  const pool = getPool();
  const r = await pool.query<{ domain: string }>(
    `SELECT domain FROM organization_domains
     WHERE workos_organization_id = $1 AND verified = true`,
    [orgId],
  );
  return r.rows.map((row) => row.domain.toLowerCase());
}

/**
 * Pure hostname-check against a pre-fetched verified-domain list.
 * No I/O. `verifiedDomains` is expected lowercased (matches what
 * `getVerifiedOrgDomains` returns). `orgId` is informational, only
 * used in the rejection log.
 */
export function checkAgentHostnameAgainstDomains(
  agentUrl: string,
  verifiedDomains: string[],
  orgId?: string,
): AgentHostnameVerification {
  let hostname: string;
  try {
    hostname = new URL(agentUrl).hostname.toLowerCase();
  } catch {
    return {
      ok: false,
      reason: 'invalid_url',
      agent_hostname: '',
      verified_domains: [],
    };
  }
  if (!hostname) {
    return {
      ok: false,
      reason: 'invalid_url',
      agent_hostname: '',
      verified_domains: [],
    };
  }

  if (verifiedDomains.length === 0) {
    logger.warn(
      { orgId, hostname },
      'Agent registration rejected — org has no verified domains',
    );
    return {
      ok: false,
      reason: 'no_verified_domains',
      agent_hostname: hostname,
      verified_domains: [],
    };
  }

  for (const d of verifiedDomains) {
    if (hostname === d || hostname.endsWith('.' + d)) {
      return { ok: true, verified_domain: d, agent_hostname: hostname };
    }
  }

  logger.warn(
    { orgId, hostname, verifiedDomains },
    'Agent hostname did not match any verified org domain',
  );
  return {
    ok: false,
    reason: 'hostname_not_in_verified_domains',
    agent_hostname: hostname,
    verified_domains: verifiedDomains,
  };
}

/**
 * Single-agent convenience wrapper. Bulk callers should prefer
 * `getVerifiedOrgDomains` + `checkAgentHostnameAgainstDomains` to
 * avoid N+1 queries.
 */
export async function verifyAgentHostname(
  orgId: string,
  agentUrl: string,
): Promise<AgentHostnameVerification> {
  const verifiedDomains = await getVerifiedOrgDomains(orgId);
  return checkAgentHostnameAgainstDomains(agentUrl, verifiedDomains, orgId);
}

/**
 * True when the verification result is a *hostname-ownership* rejection
 * the caller should surface as 400 `unverified_hostname`. `invalid_url`
 * is a separate kind of error (parser failure) and should be surfaced
 * with its own message by the caller — it isn't a claim-violation.
 *
 * Exhaustive on the `reason` union via a `never`-typed fallthrough so a
 * future rejection reason added to `AgentHostnameVerification` fails
 * to compile until this guard is updated. Without that, the union and
 * the guard could drift, silently admitting a smuggle.
 */
export function isHostnameOwnershipRejection(
  v: AgentHostnameVerification,
): v is Extract<AgentHostnameVerification, { ok: false }> & {
  reason: 'hostname_not_in_verified_domains' | 'no_verified_domains';
} {
  if (v.ok) return false;
  switch (v.reason) {
    case 'invalid_url':
      return false;
    case 'no_verified_domains':
    case 'hostname_not_in_verified_domains':
      return true;
    default: {
      const _exhaustive: never = v.reason;
      throw new Error(`Unknown AgentHostnameVerification.reason: ${_exhaustive as string}`);
    }
  }
}

/**
 * Build a user-facing error message for an unverified hostname. Used
 * both by the REST POST/PATCH path and by the `save_agent` MCP tool
 * (which returns strings to Addie). Keeps the recovery copy in one
 * place so the two surfaces stay consistent.
 */
export function buildUnverifiedHostnameMessage(
  verification: Extract<AgentHostnameVerification, { ok: false }>,
): string {
  if (verification.reason === 'invalid_url') {
    return 'Invalid agent URL — could not parse hostname.';
  }
  if (verification.reason === 'no_verified_domains') {
    return (
      'Your organization has no verified domains, so we cannot confirm ' +
      `you own the agent hostname "${verification.agent_hostname}". ` +
      'An organization owner or admin can verify a domain with a DNS TXT record ' +
      `under Linked Domains on your member profile (${LINKED_DOMAINS_URL}). ` +
      'Then register an agent URL on that domain or one of its subdomains.'
    );
  }
  const domainList = verification.verified_domains.join(', ');
  return (
    `Agent hostname "${verification.agent_hostname}" is not on a verified domain ` +
    `for your organization. Your verified domains: ${domainList}. ` +
    'Use an agent URL on one of those domains or a subdomain, or have an organization ' +
    `owner or admin verify "${verification.agent_hostname}" (or its parent domain) with ` +
    `a DNS TXT record under Linked Domains on your member profile (${LINKED_DOMAINS_URL}). ` +
    'If the agent runs on a domain your organization cannot verify, an AAO admin can register it for you.'
  );
}
