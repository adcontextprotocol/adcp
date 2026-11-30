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
 *   pat_sandbox.v1.<base64url(JSON locator)>.<random secret>
 *
 * - The locator names the session that holds the list and the list id, so
 *   any machine can find the list without an index or an `account`.
 * - The token is valid only while it equals the `authToken` stored on that
 *   list (constant-time compare), so deleting the list revokes it and a
 *   forged locator authenticates nothing.
 * - It authenticates only on the governance tenant (index.ts), and the tenant
 *   router admits only `get_property_list` for it. The handler confines the
 *   read to the token's list.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import type { AuthPrincipal, Authenticator } from '@adcp/sdk/server';
import { readExistingSession } from './state.js';

export const PROPERTY_LIST_REFERENCE_TOKEN_TAG = 'pat_sandbox.v1.';
/** Principal prefix for requests authenticated with a list reference token.
 * Deliberately not `static:`: that prefix carries sandbox-fixture privileges. */
export const PROPERTY_LIST_REFERENCE_PRINCIPAL_TAG = 'property-list-reference:';
export const PROPERTY_LIST_REFERENCE_EXTRA_KEY = 'property_list_reference';

const MAX_TOKEN_LENGTH = 1024;
// Session keys are `[A-Za-z0-9_.\-:]` and capped at 256 by the state store.
const SESSION_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,256}$/;
const LIST_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface PropertyListReferenceGrant {
  /** Session that holds the list. */
  sessionKey: string;
  listId: string;
}

/** Mint the token for a list that `sessionKey` holds. */
export function mintPropertyListReferenceToken(grant: PropertyListReferenceGrant): string {
  const locator = Buffer.from(JSON.stringify({ v: 1, s: grant.sessionKey, l: grant.listId })).toString('base64url');
  return `${PROPERTY_LIST_REFERENCE_TOKEN_TAG}${locator}.${randomBytes(24).toString('base64url')}`;
}

function parseLocator(token: string): PropertyListReferenceGrant | null {
  const parts = token.slice(PROPERTY_LIST_REFERENCE_TOKEN_TAG.length).split('.');
  if (parts.length !== 2 || !parts.every(part => SEGMENT_PATTERN.test(part))) return null;
  let locator: { v?: unknown; s?: unknown; l?: unknown };
  try {
    locator = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as typeof locator;
  } catch {
    return null;
  }
  if (
    !locator || typeof locator !== 'object'
    || locator.v !== 1
    || typeof locator.s !== 'string' || !SESSION_KEY_PATTERN.test(locator.s)
    || typeof locator.l !== 'string' || !LIST_ID_PATTERN.test(locator.l)
  ) {
    return null;
  }
  return { sessionKey: locator.s, listId: locator.l };
}

/**
 * Resolve a presented token to the list it grants. Null when the token is
 * malformed, its list no longer exists, or it is not that list's current
 * token. A state-store failure throws (an authentication error, not a miss).
 */
export async function resolvePropertyListReferenceToken(token: unknown): Promise<PropertyListReferenceGrant | null> {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
  if (!token.startsWith(PROPERTY_LIST_REFERENCE_TOKEN_TAG)) return null;
  const grant = parseLocator(token);
  if (!grant) return null;
  const session = await readExistingSession(grant.sessionKey);
  const stored = session?.propertyLists.get(grant.listId)?.authToken;
  if (typeof stored !== 'string') return null;
  const expected = Buffer.from(stored);
  const presented = Buffer.from(token);
  if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) return null;
  return grant;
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
  return `${PROPERTY_LIST_REFERENCE_PRINCIPAL_TAG}${createHash('sha256').update(token).digest('hex').slice(0, 32)}`;
}

/** Authenticator for the governance tenant's routes only. */
export function buildPropertyListReferenceAuthenticator(): Authenticator {
  return async (req): Promise<AuthPrincipal | null> => {
    const token = bearerToken(req as unknown as Request);
    if (!token?.startsWith(PROPERTY_LIST_REFERENCE_TOKEN_TAG)) return null;
    const grant = await resolvePropertyListReferenceToken(token);
    return grant ? { principal: referencePrincipal(token) } : null;
  };
}

export function isPropertyListReferencePrincipal(principal: string | undefined): boolean {
  return typeof principal === 'string' && principal.startsWith(PROPERTY_LIST_REFERENCE_PRINCIPAL_TAG);
}

/** Re-resolve the grant on a request already authenticated as a reference principal. */
export function propertyListReferenceFromRequest(req: Request): Promise<PropertyListReferenceGrant | null> {
  return resolvePropertyListReferenceToken(bearerToken(req));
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
