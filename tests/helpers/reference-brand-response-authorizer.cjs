/**
 * Reference evaluator for the AdCP 3.2 verify_brand_claim brand-authorization
 * cross-check. The fixtures are the conformance contract; this helper is one
 * executable implementation of their deterministic, post-fetch logic.
 *
 * Production verifiers still need the complete SSRF-safe brand.json/JWKS fetch
 * from the security profile. The deterministic logic below runs the shared URL
 * canonicalization vectors and binds the JWK that verified the response to the
 * unique authorized JWK by RFC 7638 thumbprint. A matching kid alone is never a
 * trust anchor.
 */

const { createHash } = require('node:crypto');

const UNRESERVED = /^[A-Za-z0-9._~-]$/;

function normalizePercentEncoding(value) {
  if (/%(?![0-9A-Fa-f]{2})/.test(value)) return null;
  return value.replace(/%([0-9A-Fa-f]{2})/g, (_match, hex) => {
    const byte = Number.parseInt(hex, 16);
    const character = String.fromCharCode(byte);
    return UNRESERVED.test(character) ? character : `%${hex.toUpperCase()}`;
  });
}

function canonicalizeFixtureUrl(raw) {
  try {
    if (typeof raw !== 'string' || /\[[^\]]*%25/i.test(raw)) return null;
    const schemeSeparator = raw.indexOf('://');
    if (schemeSeparator < 0) return null;
    const authority = raw.slice(schemeSeparator + 3).split(/[/?#]/, 1)[0];
    const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
    if (authority.length === 0 || hostPort.length === 0 || hostPort.startsWith(':')) return null;
    const beforeFragment = raw.split('#', 1)[0];
    const hasTrailingEmptyQuery = beforeFragment.endsWith('?');
    const url = new URL(raw);
    if (!url.hostname) return null;
    url.protocol = url.protocol.toLowerCase();
    url.hostname = url.hostname.toLowerCase();
    if (!url.hostname.startsWith('[') && url.hostname.includes('..')) return null;
    if (!url.hostname.startsWith('[') && url.hostname.endsWith('.')) {
      url.hostname = url.hostname.slice(0, -1);
    }
    url.username = '';
    url.password = '';
    url.hash = '';
    if ((url.protocol === 'https:' && url.port === '443') || (url.protocol === 'http:' && url.port === '80')) {
      url.port = '';
    }

    const normalizedPath = normalizePercentEncoding(url.pathname);
    const normalizedSearch = normalizePercentEncoding(url.search);
    if (normalizedPath === null || normalizedSearch === null) return null;
    url.pathname = normalizedPath;
    url.search = normalizedSearch;
    const canonical = url.href;
    return hasTrailingEmptyQuery && !canonical.includes('?') ? `${canonical}?` : canonical;
  } catch {
    return null;
  }
}

function jwkThumbprint(jwk) {
  if (!jwk || typeof jwk !== 'object') return null;

  let members;
  if (jwk.kty === 'OKP' && typeof jwk.crv === 'string' && typeof jwk.x === 'string') {
    members = { crv: jwk.crv, kty: jwk.kty, x: jwk.x };
  } else if (
    jwk.kty === 'EC'
    && typeof jwk.crv === 'string'
    && typeof jwk.x === 'string'
    && typeof jwk.y === 'string'
  ) {
    members = { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
  } else if (jwk.kty === 'RSA' && typeof jwk.e === 'string' && typeof jwk.n === 'string') {
    members = { e: jwk.e, kty: jwk.kty, n: jwk.n };
  } else {
    return null;
  }

  return createHash('sha256').update(JSON.stringify(members)).digest('base64url');
}

function defaultJwksUri(agentUrl) {
  const url = new URL(agentUrl);
  return `${url.origin}/.well-known/jwks.json`;
}

function domainFromBrandUrl(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function applicableBrandAgents(brandJson, brandDomain) {
  if (Array.isArray(brandJson.agents)) {
    return { agents: brandJson.agents, ambiguous: false };
  }

  const assertedDomain = typeof brandDomain === 'string' ? brandDomain.toLowerCase() : null;
  const houseDomain = brandJson.house?.domain?.toLowerCase();
  const houseAgents = Array.isArray(brandJson.house?.agents) ? brandJson.house.agents : [];
  if (assertedDomain !== null && assertedDomain === houseDomain) {
    return { agents: houseAgents, ambiguous: false };
  }

  const inlineBrands = Array.isArray(brandJson.brands) ? brandJson.brands : [];
  const matches = inlineBrands.filter((brand) => domainFromBrandUrl(brand?.url) === assertedDomain);
  if (matches.length !== 1) {
    return { agents: [], ambiguous: matches.length > 1 };
  }

  return {
    agents: Array.isArray(matches[0].agents) ? matches[0].agents : houseAgents,
    ambiguous: false,
  };
}

function applicableBrandRefAgents(brandJson, brandRef) {
  if (!brandRef || typeof brandRef.domain !== 'string') {
    return { agents: [], ambiguous: false };
  }

  if (typeof brandRef.brand_id !== 'string') {
    return applicableBrandAgents(brandJson, brandRef.domain);
  }

  const inlineBrands = Array.isArray(brandJson.brands) ? brandJson.brands : [];
  const matches = inlineBrands.filter((brand) => brand?.id === brandRef.brand_id);
  if (matches.length !== 1) {
    return { agents: [], ambiguous: matches.length > 1 };
  }

  const houseAgents = Array.isArray(brandJson.house?.agents) ? brandJson.house.agents : [];
  return {
    agents: Array.isArray(matches[0].agents) ? matches[0].agents : houseAgents,
    ambiguous: false,
  };
}

function assessBrandAgentAuthorization(input, policy) {
  const { agent_url: agentUrl, agent_id: agentId, kid } = input.envelope || {};
  if (!input.brand_json) {
    return { trust: 'untrusted', reason: 'BRAND_JSON_UNAVAILABLE' };
  }

  const canonicalAgentUrl = canonicalizeFixtureUrl(agentUrl);
  const resolution = applicableBrandRefAgents(input.brand_json, input.brand_ref);
  if (resolution.ambiguous) {
    return { trust: 'untrusted', reason: 'AGENT_AUTHORIZATION_AMBIGUOUS' };
  }
  const matches = resolution.agents.filter((agent) => (
    agent?.type === policy.agent_type
    && canonicalAgentUrl !== null
    && canonicalizeFixtureUrl(agent.url) === canonicalAgentUrl
    && (typeof agentId !== 'string' || agent.id === agentId)
  ));

  if (matches.length === 0) {
    return { trust: 'untrusted', reason: 'AGENT_NOT_AUTHORIZED' };
  }
  if (matches.length > 1) {
    return { trust: 'untrusted', reason: 'AGENT_AUTHORIZATION_AMBIGUOUS' };
  }

  const jwksUri = canonicalizeFixtureUrl(matches[0].jwks_uri || defaultJwksUri(matches[0].url));
  if (jwksUri === null || !jwksUri.startsWith('https://')) {
    return { trust: 'untrusted', reason: 'JWKS_UNAVAILABLE', kid };
  }
  const jwks = input.jwks_by_uri?.[jwksUri];
  if (!jwks || !Array.isArray(jwks.keys)) {
    return { trust: 'untrusted', reason: 'JWKS_UNAVAILABLE', kid, jwks_uri: jwksUri };
  }

  const keys = jwks.keys.filter((candidate) => candidate?.kid === kid);
  if (keys.length === 0) {
    return { trust: 'untrusted', reason: 'KID_NOT_AUTHORIZED', kid, jwks_uri: jwksUri };
  }
  if (keys.length > 1) {
    return { trust: 'untrusted', reason: 'KID_AUTHORIZATION_AMBIGUOUS', kid, jwks_uri: jwksUri };
  }

  const [key] = keys;
  if (
    key.adcp_use !== policy.key_purpose
    || key.use !== 'sig'
    || !Array.isArray(key.key_ops)
    || !key.key_ops.includes('verify')
  ) {
    return { trust: 'untrusted', reason: 'KEY_PURPOSE_INVALID', kid, jwks_uri: jwksUri };
  }

  const verifiedThumbprint = jwkThumbprint(input.verified_jwk);
  const authorizedThumbprint = jwkThumbprint(key);
  if (
    input.verified_jwk?.kid !== kid
    || verifiedThumbprint === null
    || authorizedThumbprint === null
    || verifiedThumbprint !== authorizedThumbprint
  ) {
    return { trust: 'untrusted', reason: 'KEY_MATERIAL_MISMATCH', kid, jwks_uri: jwksUri };
  }

  return { trust: 'trusted', kid, jwks_uri: jwksUri };
}

function assessBrandResponseAuthorization(input) {
  const { agent_url: agentUrl, brand_domain: brandDomain, kid } = input.envelope || {};
  if (!input.brand_json) {
    return { trust: 'untrusted', reason: 'BRAND_JSON_UNAVAILABLE' };
  }

  const canonicalAgentUrl = canonicalizeFixtureUrl(agentUrl);
  const resolution = applicableBrandAgents(input.brand_json, brandDomain);
  if (resolution.ambiguous) {
    return { trust: 'untrusted', reason: 'AGENT_AUTHORIZATION_AMBIGUOUS' };
  }
  const { agents } = resolution;
  const matches = agents.filter((agent) =>
    agent?.type === 'brand'
      && canonicalAgentUrl !== null
      && canonicalizeFixtureUrl(agent.url) === canonicalAgentUrl,
  );

  if (matches.length === 0) {
    return { trust: 'untrusted', reason: 'AGENT_NOT_AUTHORIZED' };
  }
  if (matches.length > 1) {
    return { trust: 'untrusted', reason: 'AGENT_AUTHORIZATION_AMBIGUOUS' };
  }

  const jwksUri = canonicalizeFixtureUrl(matches[0].jwks_uri || defaultJwksUri(matches[0].url));
  if (jwksUri === null || !jwksUri.startsWith('https://')) {
    return { trust: 'untrusted', reason: 'JWKS_UNAVAILABLE', kid };
  }
  const jwks = input.jwks_by_uri?.[jwksUri];
  if (!jwks || !Array.isArray(jwks.keys)) {
    return { trust: 'untrusted', reason: 'JWKS_UNAVAILABLE', kid, jwks_uri: jwksUri };
  }

  const keys = jwks.keys.filter((candidate) => candidate?.kid === kid);
  if (keys.length === 0) {
    return { trust: 'untrusted', reason: 'KID_NOT_AUTHORIZED', kid, jwks_uri: jwksUri };
  }
  if (keys.length > 1) {
    return { trust: 'untrusted', reason: 'KID_AUTHORIZATION_AMBIGUOUS', kid, jwks_uri: jwksUri };
  }

  const [key] = keys;
  if (
    key.adcp_use !== 'response-signing'
    || key.use !== 'sig'
    || !Array.isArray(key.key_ops)
    || !key.key_ops.includes('verify')
  ) {
    return { trust: 'untrusted', reason: 'KEY_PURPOSE_INVALID', kid, jwks_uri: jwksUri };
  }

  const verifiedThumbprint = jwkThumbprint(input.verified_jwk);
  const authorizedThumbprint = jwkThumbprint(key);
  if (
    input.verified_jwk?.kid !== kid
    || verifiedThumbprint === null
    || authorizedThumbprint === null
    || verifiedThumbprint !== authorizedThumbprint
  ) {
    return { trust: 'untrusted', reason: 'KEY_MATERIAL_MISMATCH', kid, jwks_uri: jwksUri };
  }

  return { trust: 'trusted', kid, jwks_uri: jwksUri };
}

module.exports = {
  assessBrandAgentAuthorization,
  assessBrandResponseAuthorization,
  canonicalizeFixtureUrl,
  jwkThumbprint,
};
