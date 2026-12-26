'use strict';

/**
 * Reference grader for cancellation_policy in accepted commercial terms
 * (#9736). It replays
 * static/compliance/source/test-vectors/cancellation-policy/vectors.json:
 * implementers port this file, not the prose.
 */

const { isDeepStrictEqual } = require('node:util');
const { termsDigest } = require('./terms-digest.cjs');

const UNIT_MS = { seconds: 1000, minutes: 60_000, hours: 3_600_000, days: 86_400_000 };
const TOLERANCE = 1e-9;

const instant = (value) => Date.parse(value);

function noticeMs({ interval, unit }, purchase) {
  if (unit === 'campaign') return instant(purchase.end_time) - instant(purchase.start_time);
  return interval * UNIT_MS[unit];
}

/** The policy each purchase must carry: the negotiated one, else the product's as published at acceptance. */
function gradeSnapshot({ product_at_acceptance, negotiated_policy, commercial_terms, terms_digest }) {
  const violations = [];
  const expected = negotiated_policy ?? product_at_acceptance.cancellation_policy;
  const actual = commercial_terms.purchases[0].cancellation_policy;
  if (expected && !actual) violations.push('policy_missing_from_snapshot');
  else if (!expected && actual) violations.push('policy_not_offered');
  else if (!isDeepStrictEqual(actual, expected)) violations.push('policy_differs_from_accepted');
  if (termsDigest(commercial_terms) !== terms_digest) violations.push('terms_digest_mismatch');
  return violations.sort();
}

/**
 * Grade one cancellation of `amount` of the purchase's undelivered budget.
 * `cancellation.window` names the dated window it applies to; without it, the
 * cancellation applies to a part of the flight that no window covers.
 */
function gradeCancellation({ purchase, cancellation }) {
  const policy = purchase.cancellation_policy;
  if (!policy) return { outcome: 'no_declared_terms' };

  const { amount, requested_at, window } = cancellation;
  const dated = window && (policy.dated_shares ?? []).find((entry) => isDeepStrictEqual(entry.window, window));
  const canceled = policy.canceled_amount ?? 0;
  const limits = [(purchase.budget + canceled) * (policy.max_share ?? 1) - canceled];
  if (dated) limits.push(dated.amount * dated.max_share - (dated.canceled_amount ?? 0));
  const available = Math.max(0, Math.min(...limits));
  if (amount > available + TOLERANCE) {
    return { outcome: 'refused', error_code: available > TOLERANCE ? 'REQUOTE_REQUIRED' : 'NOT_CANCELLABLE' };
  }

  const requested = instant(requested_at);
  const effective = dated && instant(window.start) > requested
    ? instant(window.start)
    : instant(cancellation.effective_at);
  if (effective - requested >= noticeMs(policy.notice_period, purchase)) return { outcome: 'allowed', fee: 0 };

  const fee = policy.cancellation_fee;
  if (fee.type === 'percent_remaining') return { outcome: 'allowed', fee: amount * fee.rate };
  if (fee.type === 'fixed_fee') return { outcome: 'allowed', fee: fee.amount };
  if (fee.type === 'full_commitment') return { outcome: 'allowed', fee: amount };
  return { outcome: 'allowed', fee: 0 };
}

/** Rules a purchase's dated windows break that the schema cannot state. */
function gradePurchase({ budget, start_time, end_time, cancellation_policy: { dated_shares = [], canceled_amount = 0 } }) {
  const violations = [];
  const windows = dated_shares
    .map(({ window }) => [instant(window.start), instant(window.end)])
    .sort((a, b) => a[0] - b[0]);
  if (windows.some(([start, end]) => end <= start)) violations.push('window_ends_before_start');
  if (windows.some(([start], i) => i > 0 && start <= windows[i - 1][1])) violations.push('windows_overlap');
  if (windows.some(([start, end]) => start < instant(start_time) || end > instant(end_time))) {
    violations.push('window_outside_flight');
  }
  const sum = (key) => dated_shares.reduce((total, entry) => total + (entry[key] ?? 0), 0);
  if (dated_shares.length > 0 && !(sum('amount') <= budget + canceled_amount + TOLERANCE)) {
    violations.push('amounts_exceed_commitment');
  }
  if (sum('canceled_amount') > canceled_amount + TOLERANCE) violations.push('window_cancellations_exceed_total');
  return violations.sort();
}

module.exports = { gradeSnapshot, gradeCancellation, gradePurchase };
