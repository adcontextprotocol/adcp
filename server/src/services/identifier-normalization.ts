import { parse as parseDomain } from 'tldts';

/**
 * Identifier normalization for the property catalog.
 *
 * All identifiers are normalized before storage or lookup to prevent
 * duplicates from case differences, protocol prefixes, www/m subdomains, etc.
 */

export interface NormalizeResult {
  type: string;
  value: string;
  modified: boolean;
  reason: string | null;
}

/**
 * Normalize a domain to its canonical form for the brand registry, member
 * profiles, and other surfaces that key on the bare apex.
 * Strips protocol, path, query, fragment, trailing dot, www/m prefix. Lowercases.
 */
export function canonicalizeBrandDomain(raw: string): string {
  return normalizeDomain(raw).value;
}

const BRAND_DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/**
 * Throw if the canonicalized value isn't a plausible domain (multi-label,
 * RFC-1123-ish). Defends against polluting the brands.domain key with values
 * like "localhost", empty strings, or unparseable garbage from upstream
 * profile fields.
 */
export function assertValidBrandDomain(canonical: string): void {
  if (
    !BRAND_DOMAIN_RE.test(canonical)
    || canonical.length > 253
    || canonical.split('.').some((label) => label.length > 63)
  ) {
    throw new Error(`"${canonical}" is not a valid brand domain.`);
  }
}

const DEVELOPMENT_DOMAIN_SUFFIXES = ['localhost', 'test', 'example', 'invalid'] as const;
const DEVELOPMENT_DOMAIN_EXACT_NAMES = new Set(['example.com', 'example.net', 'example.org']);
// IANA special-use names, listed so the decision does not depend on which of
// them the public suffix library happens to flag.
const SPECIAL_USE_DOMAIN_SUFFIXES = [
  'alt', '6tisch.arpa', 'eap.arpa', 'eap-noob.arpa', 'home.arpa',
  'in-addr.arpa', 'ip6.arpa', 'ipv4only.arpa', 'resolver.arpa', 'service.arpa',
  'example', 'example.com', 'example.net', 'example.org', 'invalid', 'local',
  'localhost', 'onion', 'test',
] as const;

/** Reserved dotted names a development caller may explicitly admit. */
export function isDevelopmentBrandDomain(domain: string): boolean {
  return DEVELOPMENT_DOMAIN_EXACT_NAMES.has(domain)
    || DEVELOPMENT_DOMAIN_SUFFIXES.some((suffix) => domain.endsWith(`.${suffix}`));
}

/**
 * Throw unless a syntactically valid domain is one a production resolver may
 * fetch: registrable under an ICANN public suffix and not special-use.
 *
 * Only the ICANN section of the Public Suffix List is consulted. A name such
 * as `github.io` is a private-section suffix, but it is also a real registered
 * domain that can serve its own brand.json, so it stays resolvable.
 */
export function assertRegistrableBrandDomain(
  canonical: string,
  options: { allowDevelopmentDomains?: boolean } = {},
): void {
  assertValidBrandDomain(canonical);
  if (options.allowDevelopmentDomains === true && isDevelopmentBrandDomain(canonical)) return;

  const parsed = parseDomain(canonical, { extractHostname: false, detectSpecialUse: true });
  const specialUse = SPECIAL_USE_DOMAIN_SUFFIXES.some(
    (suffix) => canonical === suffix || canonical.endsWith(`.${suffix}`),
  );
  if (specialUse || parsed.isIp || parsed.isSpecialUse || !parsed.isIcann || !parsed.domain) {
    throw new Error(`"${canonical}" is not a registrable production brand domain.`);
  }
}

/**
 * High-volume free-email provider domains. Exported so downstream consumers
 * (admin health checks, etc.) can stay in sync without maintaining a
 * parallel list.
 */
export const FREE_EMAIL_PROVIDER_DOMAINS: readonly string[] = [
  // Google
  'gmail.com', 'googlemail.com',
  // Microsoft
  'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
  // Yahoo
  'yahoo.com', 'yahoo.co.uk', 'ymail.com', 'rocketmail.com',
  // AOL
  'aol.com', 'aim.com',
  // Apple
  'icloud.com', 'me.com', 'mac.com',
  // Proton
  'proton.me', 'protonmail.com', 'pm.me',
  // Other providers
  'zoho.com', 'fastmail.com', 'gmx.com', 'gmx.net', 'mail.com',
  'yandex.com', 'yandex.ru', 'qq.com', '163.com', '126.com',
  // Forwarding alias / privacy-email services (multi-tenant; same blast radius as hosted mailbox providers)
  'duck.com', 'hey.com', 'tutanota.com', 'tutanota.de',
];

/**
 * Shared-platform and public-suffix domains where any one tenant claiming
 * the apex would steal the brand identity for thousands of others. WorkOS
 * may or may not reject these at create — defense in depth so the
 * brand-claim flow can't accidentally hand `vercel.app` to one member.
 *
 * Not exhaustive — for full coverage we'd need the public-suffix list
 * from publicsuffix.org. This blocks the highest-volume offenders.
 */
export const SHARED_PLATFORM_DOMAINS = new Set<string>([
  // Hosting / serverless
  'vercel.app', 'vercel.com', 'netlify.app', 'netlify.com', 'fly.dev',
  'fly.io', 'render.com', 'pages.dev', 'workers.dev', 'web.app',
  'firebaseapp.com', 'cloudfront.net', 'amplifyapp.com', 'replit.app',
  'replit.dev', 'repl.co', 'glitch.me', 'azurewebsites.net', 'herokuapp.com',
  // Content platforms
  'github.io', 'gitlab.io', 'bitbucket.io', 'readthedocs.io',
  'medium.com', 'substack.com', 'wordpress.com', 'blogspot.com',
  'tumblr.com', 'wixsite.com', 'squarespace.com',
  // Social / profile platforms — owned by other entities, claiming one would
  // route their entire user base into the claiming tenant via auto-link
  // (e.g., Mangrove had `linkedin.com` as their primary brand domain).
  'linkedin.com', 'twitter.com', 'x.com', 'facebook.com', 'fb.com',
  'instagram.com', 'youtube.com', 'tiktok.com', 'reddit.com',
  'pinterest.com', 'discord.com', 'snapchat.com', 'threads.net',
  'whatsapp.com', 'wa.me',
  // Common eTLDs that pass the apex regex
  'co.uk', 'co.jp', 'com.au', 'com.br', 'co.in', 'co.nz', 'co.za',
  'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ne.jp', 'or.jp',
  // Free email providers — claiming one would auto-assign brand identity for
  // every user on that service. WorkOS DNS verification blocks this in practice
  // but this is defense-in-depth for admin overrides and future trust paths.
  ...FREE_EMAIL_PROVIDER_DOMAINS,
]);

/**
 * Shared-content / SaaS domains where any subdomain belongs to the platform
 * vendor, not the tenant whose content is hosted there. Stage 0.3 surfaced
 * `243380875.fs1.hubspotusercontent-na2.net` as a stored brand domain —
 * exact-match against the apex misses that, so we also reject anything
 * ending in one of these suffixes.
 *
 * Suffix matches must include the leading `.` (so `hubspotusercontent.com`
 * matches `foo.hubspotusercontent.com` but not `xhubspotusercontent.com`).
 */
const SHARED_PLATFORM_SUFFIXES: readonly string[] = [
  // HubSpot user-content CDN (multi-region)
  '.hubspotusercontent.com',
  '.hubspotusercontent-na1.net', '.hubspotusercontent-na2.net',
  '.hubspotusercontent-eu1.net', '.hubspotusercontent-ap1.net',
  // Other shared SaaS content hosts
  '.amazonaws.com',                        // S3 buckets, Amplify, etc.
  '.googleusercontent.com',                // Drive shares, public Sheets, etc.
  '.atlassian.net',                        // Confluence/Jira hosted
  '.zendesk.com', '.freshdesk.com',        // Helpdesk hosted
  '.salesforce.com', '.force.com', '.lightning.force.com',
  '.shopify.com', '.myshopify.com',
  '.typeform.com', '.airtable.com', '.notion.site',
  '.canva.site', '.canva.com',
  '.mailchimp.com', '.intercom.io',
];

/**
 * Throw if a caller is trying to claim a domain that's a shared platform
 * (vercel.app, github.io), a public-suffix etld (co.uk), a free-email
 * provider (gmail.com), or a subdomain of a shared SaaS host
 * (243380875.fs1.hubspotusercontent-na2.net). Used by the brand-claim flow
 * before issuing a verification challenge.
 */
export function assertClaimableBrandDomain(canonical: string): void {
  assertValidBrandDomain(canonical);
  if (SHARED_PLATFORM_DOMAINS.has(canonical)) {
    throw new Error(`"${canonical}" is a shared platform or public-suffix domain and can't be claimed as a single brand.`);
  }
  for (const suffix of SHARED_PLATFORM_SUFFIXES) {
    if (canonical.endsWith(suffix)) {
      throw new Error(`"${canonical}" is hosted on a shared SaaS platform (${suffix.slice(1)}) and can't be claimed as a brand domain.`);
    }
  }
}

function normalizeDomain(raw: string): { value: string; reason: string | null } {
  let canonical = raw.trim();
  // Strip protocol
  canonical = canonical.replace(/^https?:\/\//i, '');
  // Strip path, query, fragment by finding the first occurrence
  const pathIdx = canonical.search(/[/?#]/);
  if (pathIdx !== -1) canonical = canonical.substring(0, pathIdx);
  // Strip trailing dot and slash
  if (canonical.endsWith('.')) canonical = canonical.slice(0, -1);
  if (canonical.endsWith('/')) canonical = canonical.slice(0, -1);
  canonical = canonical.toLowerCase();

  let reason: string | null = null;

  if (canonical.startsWith('www.')) {
    canonical = canonical.slice(4);
    reason = 'www_stripped';
  } else if (canonical.startsWith('m.')) {
    canonical = canonical.slice(2);
    reason = 'm_stripped';
  } else if (canonical !== raw.trim().toLowerCase()) {
    reason = 'normalized';
  }

  return { value: canonical, reason };
}

/**
 * Normalize a subdomain identifier.
 * Like domain but preserves subdomains (no www/m stripping).
 */
function normalizeSubdomain(raw: string): { value: string; reason: string | null } {
  let canonical = raw.trim();
  canonical = canonical.replace(/^https?:\/\//i, '');
  const pathIdx = canonical.search(/[/?#]/);
  if (pathIdx !== -1) canonical = canonical.substring(0, pathIdx);
  if (canonical.endsWith('.')) canonical = canonical.slice(0, -1);
  if (canonical.endsWith('/')) canonical = canonical.slice(0, -1);
  canonical = canonical.toLowerCase();

  return {
    value: canonical,
    reason: canonical !== raw.trim().toLowerCase() ? 'normalized' : null,
  };
}

/**
 * Normalize an RSS URL.
 * Lowercases scheme and host, preserves path case.
 */
function normalizeRssUrl(raw: string): { value: string; reason: string | null } {
  try {
    const url = new URL(raw.trim());
    const canonical = `${url.protocol}//${url.host.toLowerCase()}${url.pathname}${url.search}`;
    return {
      value: canonical,
      reason: canonical !== raw.trim() ? 'normalized' : null,
    };
  } catch {
    return { value: raw.trim().toLowerCase(), reason: 'normalized' };
  }
}

/**
 * Default normalization: lowercase only.
 */
function normalizeDefault(raw: string): { value: string; reason: string | null } {
  const canonical = raw.trim().toLowerCase();
  return {
    value: canonical,
    reason: canonical !== raw.trim() ? 'normalized' : null,
  };
}

/**
 * Normalize an identifier based on its type.
 */
export function normalizeIdentifier(type: string, value: string): NormalizeResult {
  let result: { value: string; reason: string | null };

  switch (type) {
    case 'domain':
      result = normalizeDomain(value);
      break;
    case 'subdomain':
      result = normalizeSubdomain(value);
      break;
    case 'rss_url':
      result = normalizeRssUrl(value);
      break;
    default:
      // ios_bundle, android_package, apple_app_store_id, google_play_id,
      // roku_store_id, fire_tv_asin, samsung_app_id, apple_tv_bundle,
      // bundle_id, venue_id, screen_id, openooh_venue_type,
      // apple_podcast_id, spotify_collection_id, podcast_guid, network_id
      result = normalizeDefault(value);
      break;
  }

  return {
    type,
    value: result.value,
    modified: result.reason !== null,
    reason: result.reason,
  };
}

/**
 * Normalize a batch of identifiers.
 */
export function normalizeIdentifiers(
  identifiers: Array<{ type: string; value: string }>
): NormalizeResult[] {
  return identifiers.map(({ type, value }) => normalizeIdentifier(type, value));
}
