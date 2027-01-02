'use strict';

/**
 * Reference `terms_digest` over a commercial_terms object: SHA-256 of the RFC
 * 8785 (JCS) serialization of the signed members, base64url, prefixed
 * `sha256:`. The signed members are the ones `signed_fields` names plus
 * `signed_fields` itself, or every member when `signed_fields` is absent.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalize } = require('@adcp/sdk');

function jcs(value) {
  return canonicalize(value);
}

const COMMERCIAL_TERMS_SCHEMA = path.join(
  __dirname, '..', '..', 'static', 'schemas', 'source', 'media-buy', 'commercial-terms.json',
);

/** The top-level members this release of commercial-terms.json defines, except signed_fields. */
function definedMembers() {
  const schema = JSON.parse(fs.readFileSync(COMMERCIAL_TERMS_SCHEMA, 'utf8'));
  return Object.keys(schema.properties).filter((name) => name !== 'signed_fields');
}

/**
 * Faults that make signed_fields unusable for computing a digest: a name that
 * is not a member of the terms, and names out of UTF-8 byte order.
 */
function listFaults(commercialTerms) {
  const names = commercialTerms.signed_fields;
  if (!Array.isArray(names)) return [{ code: 'not_an_array', message: 'signed_fields is not an array' }];
  const faults = [];
  for (const name of names) {
    if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(commercialTerms, name)) {
      faults.push({ code: 'names_member_not_carried', message: `signed_fields names ${JSON.stringify(name)}, which the terms do not carry` });
    }
  }
  const bytes = names.map((name) => Buffer.from(String(name), 'utf8'));
  for (let i = 1; i < bytes.length; i += 1) {
    if (Buffer.compare(bytes[i - 1], bytes[i]) > 0) {
      faults.push({ code: 'not_sorted', message: 'signed_fields is not sorted in ascending order of UTF-8 bytes' });
      break;
    }
  }
  return faults;
}

/**
 * Faults that make signed terms unacceptable to a receiver: the list faults,
 * plus a member the terms carry that this release defines but signed_fields
 * leaves out. The schema checks the rest (format, uniqueness, the four
 * required names).
 */
function signedFieldsFaults(commercialTerms, defined = definedMembers()) {
  const names = commercialTerms.signed_fields;
  if (names === undefined) return [];
  const faults = listFaults(commercialTerms);
  if (!Array.isArray(names)) return faults;
  for (const name of defined) {
    if (Object.prototype.hasOwnProperty.call(commercialTerms, name) && !names.includes(name)) {
      faults.push({ code: 'omits_carried_defined_member', message: `signed_fields leaves out ${JSON.stringify(name)}, which the terms carry and this schema defines` });
    }
  }
  return faults;
}

function signedMembers(commercialTerms) {
  const names = commercialTerms.signed_fields;
  if (names === undefined) return commercialTerms;
  const faults = listFaults(commercialTerms);
  if (faults.length > 0) throw new Error(faults.map((fault) => fault.message).join('; '));
  const signed = { signed_fields: names };
  for (const name of names) signed[name] = commercialTerms[name];
  return signed;
}

function termsDigest(commercialTerms) {
  return `sha256:${crypto.createHash('sha256').update(jcs(signedMembers(commercialTerms)), 'utf8').digest('base64url')}`;
}

module.exports = { definedMembers, jcs, signedFieldsFaults, signedMembers, termsDigest };
