/**
 * Property list reference credentials: the `auth_token` that
 * `create_property_list` returns.
 *
 * Spec (docs/governance/property/tasks/property_lists.mdx, "Resolving a
 * property list reference"): a receiver sends the token as
 * `Authorization: Bearer <auth_token>` and the managing agent "MUST accept
 * this credential in place of its normal authentication". The token
 * authorizes read-only `get_property_list` on its one list and the list's
 * continuation pages, never other lists, list enumeration, or mutations, and
 * needs no `account` argument.
 *
 *   pat_sandbox.v2.<43 base64url characters: 32 random bytes>
 *
 * - The token is opaque: nothing in it comes from the session, account, user
 *   or list. The holder learns nothing about the issuer from it.
 * - The governance tenant finds the list through an index in the session
 *   store (state.ts), keyed by SHA-256 of the token, so every machine can
 *   resolve it.
 * - The list stores only the token's SHA-256 (`authTokenHash`); the raw
 *   token is returned once, by create_property_list. A token is valid only
 *   while its hash equals the one stored on that list (constant-time
 *   compare). Deleting the list or clearing its session revokes it, and an
 *   orphaned index row resolves nothing.
 * - One exception to hash-only storage: create_property_list is idempotent,
 *   so the replay store (idempotency.ts) keeps its full response, raw token
 *   included, for REPLAY_TTL_SECONDS. A replay has to return `auth_token`,
 *   which the response schema requires.
 * - A reference read returns the list without the owner's `account`, `brand`
 *   or `webhook_url` (property-handlers.ts).
 * - It authenticates only on the governance tenant (index.ts), and the tenant
 *   router admits only `get_property_list` for it. The handler confines the
 *   read to the token's list.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import type { AuthPrincipal, Authenticator } from '@adcp/sdk/server';
import {
  deletePropertyListReferenceIndex,
  getPropertyListReferenceIndex,
  propertyListReferenceTokenHash,
  putPropertyListReferenceIndex,
  readExistingSession,
} from './state.js';

export const PROPERTY_LIST_REFERENCE_TOKEN_TAG = 'pat_sandbox.v2.';
/** Principal prefix for requests authenticated with a list reference token.
 * Deliberately not `static:`: that prefix carries sandbox-fixture privileges. */
export const PROPERTY_LIST_REFERENCE_PRINCIPAL_TAG = 'property-list-reference:';
export const PROPERTY_LIST_REFERENCE_EXTRA_KEY = 'property_list_reference';

const TOKEN_BYTES = 32;
// 32 bytes are exactly 43 unpadded base64url characters.
const TOKEN_PATTERN = /^pat_sandbox\.v2\.[A-Za-z0-9_-]{43}$/;

export interface PropertyListReferenceGrant {
  /** Session that holds the list. */
  sessionKey: string;
  listId: string;
}

/**
 * Mint the reference token for a list `sessionKey` holds and index it. The
 * caller stores `tokenHash` on the list (never `token`) and returns `token`
 * once; until the list carries the hash, the index row resolves nothing.
 */
export async function issuePropertyListReferenceToken(
  grant: PropertyListReferenceGrant,
): Promise<{ token: string; tokenHash: string }> {
  const token = `${PROPERTY_LIST_REFERENCE_TOKEN_TAG}${randomBytes(TOKEN_BYTES).toString('base64url')}`;
  const tokenHash = propertyListReferenceTokenHash(token);
  await putPropertyListReferenceIndex(tokenHash, grant);
  return { token, tokenHash };
}

/** Remove a list's token from the index (the list is being deleted). */
export async function revokePropertyListReferenceToken(tokenHash: string | undefined): Promise<void> {
  if (typeof tokenHash !== 'string' || !tokenHash) return;
  await deletePropertyListReferenceIndex(tokenHash);
}

const TOKEN_HASH_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Resolve a presented token to the list it grants. Null when the token is
 * malformed, unindexed, its list no longer exists, or it is not that list's
 * current token. A state-store failure throws (an authentication error, not a
 * miss). Earlier token formats, and lists that stored a raw token before
 * hashing, are not accepted: none ever authenticated.
 */
export async function resolvePropertyListReferenceToken(token: unknown): Promise<PropertyListReferenceGrant | null> {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return null;
  const presentedHash = propertyListReferenceTokenHash(token);
  const entry = await getPropertyListReferenceIndex(presentedHash);
  if (!entry) return null;
  const session = await readExistingSession(entry.sessionKey);
  const storedHash = session?.propertyLists.get(entry.listId)?.authTokenHash;
  if (typeof storedHash !== 'string' || !TOKEN_HASH_PATTERN.test(storedHash)) return null;
  if (!timingSafeEqual(Buffer.from(storedHash, 'hex'), Buffer.from(presentedHash, 'hex'))) return null;
  return { sessionKey: entry.sessionKey, listId: entry.listId };
}

function bearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

function referencePrincipal(token: string): string {
  // Opaque and non-reversible: the principal feeds idempotency scoping and
  // logs, so it must not carry the credential.
  return `${PROPERTY_LIST_REFERENCE_PRINCIPAL_TAG}${propertyListReferenceTokenHash(token).slice(0, 32)}`;
}

// The authenticator's verified grant, so the router does not load the owner's
// session a second time for the same request.
const verifiedGrants = new WeakMap<object, PropertyListReferenceGrant>();

/** Authenticator for the governance tenant's routes only. */
export function buildPropertyListReferenceAuthenticator(): Authenticator {
  return async (req): Promise<AuthPrincipal | null> => {
    const token = bearerToken(req as unknown as Request);
    if (!token?.startsWith(PROPERTY_LIST_REFERENCE_TOKEN_TAG)) return null;
    const grant = await resolvePropertyListReferenceToken(token);
    if (!grant) return null;
    verifiedGrants.set(req, grant);
    return { principal: referencePrincipal(token) };
  };
}

export function isPropertyListReferencePrincipal(principal: string | undefined): boolean {
  return typeof principal === 'string' && principal.startsWith(PROPERTY_LIST_REFERENCE_PRINCIPAL_TAG);
}

/** The grant of a request already authenticated as a reference principal. */
export async function propertyListReferenceFromRequest(req: Request): Promise<PropertyListReferenceGrant | null> {
  return verifiedGrants.get(req) ?? resolvePropertyListReferenceToken(bearerToken(req));
}

/** Shape the router stamps on `req.auth.extra` for a verified token. */
export interface PropertyListReferenceExtra {
  session_key: string;
  list_id: string;
}

/** Read the router-stamped grant from trusted auth `extra`. */
export function propertyListReferenceFromExtra(
  extra: Record<string, unknown> | undefined,
): Readonly<PropertyListReferenceGrant> | undefined {
  const value = extra?.[PROPERTY_LIST_REFERENCE_EXTRA_KEY] as Partial<PropertyListReferenceExtra> | undefined;
  if (!value || typeof value !== 'object') return undefined;
  if (typeof value.session_key !== 'string' || typeof value.list_id !== 'string') return undefined;
  return { sessionKey: value.session_key, listId: value.list_id };
}

/** MCP methods a reference token may use besides `get_property_list`. */
const ALLOWED_MCP_METHODS = new Set(['initialize', 'notifications/initialized', 'ping', 'tools/list']);

/** Whether a JSON-RPC body is within the token's read-only surface. */
export function isPropertyListReferenceRequestAllowed(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const message = body as { method?: unknown; params?: { name?: unknown } };
  if (typeof message.method !== 'string') return false;
  if (ALLOWED_MCP_METHODS.has(message.method)) return true;
  return message.method === 'tools/call' && message.params?.name === 'get_property_list';
}
