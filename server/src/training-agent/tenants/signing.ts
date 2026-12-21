/**
 * Per-tenant signing material.
 *
 * Each tenant has its own Ed25519 keypair and KID. Public keys aggregate
 * into a shared `/.well-known/brand.json` at the host root — RFC 5785
 * well-known URIs are origin-scoped, so path-based tenants on one host
 * share the discovery file. The SDK's TenantRegistry default JWKS
 * validator fetches `new URL('/.well-known/brand.json', agentUrl)` which
 * resolves to host root regardless of the tenant's path prefix.
 *
 * Production: per-tenant GCP KMS keys (env vars
 * `GCP_KMS_WEBHOOK_KEY_VERSION_${TENANT_ID}`). Until KMS keys are
 * provisioned, ephemeral per-tenant keys generated at boot. KIDs change
 * across restarts — fine for the sandbox, AAO certification waits for
 * KMS-backed keys.
 */

import { generateKeyPairSync, randomBytes } from 'node:crypto';
import type { TenantSigningKey } from '@adcp/sdk/server';
import type { AdcpJsonWebKey } from '@adcp/sdk/signing';
import { createLogger } from '../../logger.js';
import { getGovernanceSigningPublicJwk } from '../governance-signing.js';
import { getBrandResponseSigningPublicJwk } from '../brand-response-signing.js';

const logger = createLogger('training-agent-tenant-signing');

interface TenantMaterial {
  signingKey: TenantSigningKey;
  publicJwk: AdcpJsonWebKey;
}

const DEFAULT_KID_PREFIX = 'training-';

const materials: Map<string, TenantMaterial> = new Map();
/** The kid prefix each cached tenant's material was created with. */
const materialPrefixes: Map<string, string> = new Map();

type AdcpKeyPurpose = 'request-signing';

interface EphemeralEd25519 {
  kid: string;
  privateJwk: Record<string, unknown>;
  publicJwk: Record<string, unknown>;
  brandJwk: AdcpJsonWebKey;
}

/** Generate an ephemeral Ed25519 keypair for a tenant + purpose. */
function generateEphemeralEd25519(tenantId: string, purpose: AdcpKeyPurpose, kidSuffix: string, kidPrefix: string): EphemeralEd25519 {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const privateJwk = privateKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const publicJwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const kid = `${kidPrefix}${tenantId}-${kidSuffix}${randomBytes(4).toString('hex')}`;
  const brandJwk: AdcpJsonWebKey = {
    ...publicJwk,
    kid,
    alg: 'EdDSA',
    adcp_use: purpose,
    key_ops: ['verify'],
    use: 'sig',
  } as AdcpJsonWebKey;
  logger.warn(
    { tenantId, kid, purpose },
    'Tenant signing key generated ephemerally. Provision KMS-backed keys for stable kids.',
  );
  return { kid, privateJwk, publicJwk, brandJwk };
}

function generateEphemeralKey(tenantId: string, kidPrefix: string): TenantMaterial {
  const e = generateEphemeralEd25519(tenantId, 'request-signing', '', kidPrefix);
  return {
    signingKey: {
      keyId: e.kid,
      publicJwk: { ...e.publicJwk, kid: e.kid },
      privateJwk: { ...e.privateJwk, kid: e.kid },
    },
    publicJwk: e.brandJwk,
  };
}

/**
 * Get-or-create signing material for a tenant. Memoizes per process. The kid
 * is `<kidPrefix><tenantId>-<random>`; the prefix defaults to `training-`.
 */
export function getTenantSigningMaterial(tenantId: string, kidPrefix?: string): TenantMaterial {
  const prefix = kidPrefix ?? DEFAULT_KID_PREFIX;
  let m = materials.get(tenantId);
  if (m) {
    const cachedPrefix = materialPrefixes.get(tenantId);
    if (cachedPrefix !== prefix) {
      throw new Error(`Signing material for tenant ${tenantId} was created with kid prefix '${cachedPrefix}', not '${prefix}'`);
    }
    return m;
  }
  m = generateEphemeralKey(tenantId, prefix);
  materials.set(tenantId, m);
  materialPrefixes.set(tenantId, prefix);
  return m;
}

/**
 * Aggregate public JWKs across all registered tenants. Served at the host's
 * `/.well-known/brand.json` so the SDK validator finds each tenant's kid in
 * one shared discovery document.
 *
 * Includes the governance-signing and brand response-signing keys alongside
 * per-tenant transport keys. The JWS profiles require these keys to be
 * discoverable on the issuer's published JWKS but to occupy a distinct `kid`
 * and `adcp_use` from transport-signing material — the brand response-signing
 * key carries `adcp_use: response-signing` so a verify_brand_claim verifier
 * resolving the envelope's `kid` enforces purpose at the JWK.
 */
export function getAggregatedPublicJwks(): { keys: AdcpJsonWebKey[] } {
  return {
    keys: [
      ...Array.from(materials.values()).map(m => m.publicJwk),
      getGovernanceSigningPublicJwk(),
      getBrandResponseSigningPublicJwk(),
    ],
  };
}

/** Reset state — tests only. */
export function resetTenantSigning(): void {
  materials.clear();
  materialPrefixes.clear();
}
