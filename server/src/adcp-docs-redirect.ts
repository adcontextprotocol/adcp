/**
 * The protocol docs live on Mintlify at docs.adcontextprotocol.org, but many
 * links (in this repo and elsewhere) point at https://adcontextprotocol.org/docs/...
 * The apex host has no /docs route of its own, so those links 404 on the
 * Express app. This maps /docs/* on the AdCP apex host onto the same path and
 * query on the docs host, and bare /docs onto the docs home.
 *
 * The caller decides whether the request is on an AdCP host; this module only
 * decides whether the path is a docs path and builds the target.
 */

export const ADCP_DOCS_ORIGIN = 'https://docs.adcontextprotocol.org';

/**
 * Returns the docs-host URL for a GET/HEAD request to `/docs` or `/docs/...`,
 * or null when the request should fall through. `originalUrl` is the raw
 * request target (path plus optional query string).
 *
 * The origin is fixed: the path is appended to ADCP_DOCS_ORIGIN, never parsed
 * as a URL of its own, and the result is checked to still be on that origin,
 * so no request can redirect anywhere else.
 */
export function adcpDocsRedirectLocation(method: string, originalUrl: string): string | null {
  if (method !== 'GET' && method !== 'HEAD') return null;
  const queryStart = originalUrl.indexOf('?');
  const pathname = queryStart === -1 ? originalUrl : originalUrl.slice(0, queryStart);
  if (pathname !== '/docs' && !pathname.startsWith('/docs/')) return null;

  // The docs host has no page at /docs itself; its root is the docs home.
  if (pathname === '/docs' || pathname === '/docs/') {
    return `${ADCP_DOCS_ORIGIN}/${queryStart === -1 ? '' : originalUrl.slice(queryStart)}`;
  }

  // The pathname starts with "/docs", so the constant prefix ends at the
  // host's trailing slash and the request text can only ever be a path.
  const location = `${ADCP_DOCS_ORIGIN}/${originalUrl.slice(1)}`;
  try {
    if (new URL(location).origin !== ADCP_DOCS_ORIGIN) return null;
  } catch {
    return null;
  }
  return location;
}
