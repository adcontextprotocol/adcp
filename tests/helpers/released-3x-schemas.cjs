'use strict';

// The AdCP 3.x compatibility tasks are not in the 4.0 source schemas. Tests that
// still exercise a 3.x call read the schemas of the last released 3.x bundle.
const fs = require('node:fs');
const path = require('node:path');

const RELEASED_3X_VERSION = '3.3.7';
const RELEASED_3X_DIR = path.join(__dirname, '..', '..', 'dist', 'schemas', RELEASED_3X_VERSION);

/** Read a released schema by path, `/schemas/...` id or absolute `$ref`. */
function readReleasedSchema(uri) {
  const relative = uri.replace(/^(?:https:\/\/adcontextprotocol\.org)?\/schemas\/(?:3\.3\.7\/)?/, '');
  return JSON.parse(fs.readFileSync(path.join(RELEASED_3X_DIR, relative), 'utf8'));
}

// Request and response schemas of the tasks 4.0 removed (#8757).
const RETIRED_TASK_SCHEMA = /(?:media-buy|creative)\/(?:get-products|create-media-buy|update-media-buy|list-creative-formats)-[a-z-]+\.json$/;

/** Whether `uri` names a schema of a task that exists only in 3.x. */
const isRetiredTaskSchema = (uri) => RETIRED_TASK_SCHEMA.test(uri);

module.exports = { RELEASED_3X_VERSION, RELEASED_3X_DIR, readReleasedSchema, isRetiredTaskSchema };

const compiled = new Map();
let releasedAjv;

/** Compile a released 3.x schema with its own Ajv, apart from the source schemas. */
async function compileReleasedSchema(uri) {
  if (!releasedAjv) {
    const Ajv = require('ajv');
    releasedAjv = new Ajv({
      allErrors: true,
      strict: false,
      discriminator: true,
      loadSchema: async (ref) => readReleasedSchema(ref),
    });
    require('ajv-formats')(releasedAjv);
  }
  if (!compiled.has(uri)) compiled.set(uri, releasedAjv.compileAsync(readReleasedSchema(uri)));
  return compiled.get(uri);
}

module.exports.compileReleasedSchema = compileReleasedSchema;
