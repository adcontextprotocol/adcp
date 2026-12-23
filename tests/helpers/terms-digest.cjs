'use strict';

/**
 * Reference `terms_digest` over a commercial_terms object: SHA-256 of the RFC
 * 8785 (JCS) serialization of the signed members, base64url, prefixed
 * `sha256:`. The signed members are the ones `signed_fields` names plus
 * `signed_fields` itself, or every member when `signed_fields` is absent.
 */

const crypto = require('node:crypto');
const { canonicalize } = require('@adcp/sdk');

function jcs(value) {
  return canonicalize(value);
}

/**
 * Faults that make signed terms unacceptable before any digest is computed:
 * a name that is not a member of the terms, and names out of UTF-8 byte order.
 * The schema checks the rest (format, uniqueness, the four required names).
 */
function signedFieldsFaults(commercialTerms) {
  const names = commercialTerms.signed_fields;
  if (names === undefined) return [];
  if (!Array.isArray(names)) return ['signed_fields is not an array'];
  const faults = [];
  for (const name of names) {
    if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(commercialTerms, name)) {
      faults.push(`signed_fields names ${JSON.stringify(name)}, which the terms do not carry`);
    }
  }
  const bytes = names.map((name) => Buffer.from(String(name), 'utf8'));
  for (let i = 1; i < bytes.length; i += 1) {
    if (Buffer.compare(bytes[i - 1], bytes[i]) > 0) {
      faults.push('signed_fields is not sorted in ascending order of UTF-8 bytes');
      break;
    }
  }
  return faults;
}

function signedMembers(commercialTerms) {
  const names = commercialTerms.signed_fields;
  if (names === undefined) return commercialTerms;
  const faults = signedFieldsFaults(commercialTerms);
  if (faults.length > 0) throw new Error(faults.join('; '));
  const signed = { signed_fields: names };
  for (const name of names) signed[name] = commercialTerms[name];
  return signed;
}

function termsDigest(commercialTerms) {
  return `sha256:${crypto.createHash('sha256').update(jcs(signedMembers(commercialTerms)), 'utf8').digest('base64url')}`;
}

module.exports = { jcs, signedFieldsFaults, signedMembers, termsDigest };
