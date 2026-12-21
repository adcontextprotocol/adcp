// Offline example for the broadcast guide. The caller validates the messages,
// checks access to the material and enforces immutable revisions before use.

function references(creative) {
  return (creative.industry_identifiers ?? []).filter(id => id.type === 'delivery_platform');
}

// At assignment use the full product, even when discovery projected fields.
function acceptsDelivery(product, creative) {
  const refs = references(creative);
  if (!refs.length) return !product.delivery_platform_required;
  if (refs.length !== 1) return false;
  const { domain, brand_id } = refs[0].platform_brand;
  return (product.accepted_delivery_platforms ?? []).some(p => p.domain === domain && p.brand_id === brand_id);
}

// One seller, current revisions only. Start the check when an accepted
// submission becomes current. Staged updates wait for promotion.
function broadcastChecks(startCheck) {
  const current = new Map();
  const key = (accountId, creativeId) => JSON.stringify([accountId, creativeId]);

  function activate(accountId, creative) {
    const id = key(accountId, creative.creative_id);
    const [ref, extra] = references(creative);
    if (extra) throw new Error('Ambiguous delivery platform reference');
    if (!ref) {
      current.delete(id);
      return;
    }
    if (!creative.revision_id) throw new Error('Missing creative revision');
    if (current.get(id)?.revision === creative.revision_id) return;
    const check = { revision: creative.revision_id, result: { status: 'pending' } };
    current.set(id, check);
    // Capture the submission, even when a platform reuses the same material ID.
    // A late reply can only update its own check.
    startCheck(accountId, ref, result => { check.result = result; });
  }

  function read(row) {
    const check = current.get(key(row.account.account_id, row.creative_id));
    if (!check || check.revision !== row.revision_id) return row;
    return { ...row, delivery_platform_qc: check.result };
  }

  return { activate, read };
}

module.exports = { acceptsDelivery, broadcastChecks };
