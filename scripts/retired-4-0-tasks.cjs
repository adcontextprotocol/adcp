'use strict';

// Tasks AdCP 4.0 removed (#8757). Their schemas left the source tree, but 3.x
// agents still serve them and storyboards and docs still name them. Lints read
// this so they keep checking those steps and links instead of skipping them.
const fs = require('node:fs');
const path = require('node:path');

const RELEASED_3X_ROOT = path.join(__dirname, '..', 'dist', 'schemas', '3.3.7');
// Marks a ref as resolving inside the released bundle, so a retired schema is
// read together with its own release and not with the 4.0 source tree.
const RELEASED_REF_PREFIX = '/schemas-3x/';
const RETIRED_TASK_SCHEMA = /^(?:\/schemas\/)?((?:media-buy|creative)\/(?:get-products|create-media-buy|update-media-buy|list-creative-formats)-[a-z-]+\.json)$/;

/**
 * The last released 3.x schema for a retired task, or for a `$ref` inside one.
 * Returns null for every other ref.
 */
function readRetiredSchema(ref) {
  const relative = ref.startsWith(RELEASED_REF_PREFIX)
    ? ref.slice(RELEASED_REF_PREFIX.length)
    : RETIRED_TASK_SCHEMA.exec(ref)?.[1];
  if (!relative) return null;
  const text = fs.readFileSync(path.join(RELEASED_3X_ROOT, relative), 'utf8');
  return JSON.parse(text.replaceAll('https://adcontextprotocol.org/schemas/3.3.7/', RELEASED_REF_PREFIX));
}

module.exports = {
  readRetiredSchema,
  RELEASED_3X_ROOT,
  RETIRED_TASKS: ['create_media_buy', 'get_products', 'list_creative_formats', 'update_media_buy'],
  // Declared `x-mutates-state: true` in 3.x.
  RETIRED_STATE_MUTATING_TASKS: ['create_media_buy', 'get_products', 'update_media_buy'],
  // Required `idempotency_key` in 3.x, with the request schema storyboards cite.
  RETIRED_IDEMPOTENT_TASKS: {
    create_media_buy: 'media-buy/create-media-buy-request.json',
    update_media_buy: 'media-buy/update-media-buy-request.json',
  },
};
