'use strict';

/**
 * Generate each task's response from its status bodies.
 *
 * A task response is the protocol envelope plus one body. A body declares
 * only its own fields: it neither composes `core/protocol-envelope.json` nor
 * declares, requires or excludes an envelope field; the envelope declares
 * them all, `status` included, and the generated response composes it once,
 * at its root. A rule a status sets on an envelope field (a failed
 * request_account response carries `adcp_error`, a completed refine_proposals
 * response carries no `task_id`) is the response's, not the body's: it lives
 * in scripts/task-response-rules.json, keyed by task and status, and the
 * generated response conjoins it with that status's body wherever it
 * composes the body. The task-lifecycle schemas are the exception: the
 * submitted, working and input-required bodies, which compose
 * `core/task-<status>.json`, and the get_task_status bodies compose the
 * envelope as the published status files did. The file name says which
 * status a body serves:
 *
 *   <task>-completed.json                      completed
 *   <task>-async-response-<status>.json        submitted, working, input-required
 *   <task>-<status>.json                       rejected, failed, ...
 *
 * The build generates `<protocol>/<task>-response.json` for every task: a
 * `oneOf` discriminated by `status`, with one branch per status that has a
 * body and one per status the task's response admitted before the bodies
 * were split (scripts/task-response-statuses.json, derived from that tree by
 * scripts/derive-task-response-statuses.cjs). Like every task response before
 * the split, the response composes the protocol envelope at its root, and no
 * completed or other non-lifecycle body composes it. Each
 * branch requires `status` and pins it to the branch's own value, so the
 * branches are disjoint, and requires what its status's own body requires at
 * its root (a failed response carries the failed body's `errors`). A
 * status the response admitted only through a branch or a condition that
 * named it composes its body. A status the response admitted openly, through
 * its open root or a branch that left `status` open, keeps that rule: its
 * branch composes any of its own body and the body that holds that content
 * now, the completed body for the response's success content and the
 * `<task>-failed.json` body for an error branch's. A status with a body that
 * the response did not admit (a working payload on the async channel, say)
 * composes its body. A status with neither has no branch. The status consts appear only in this
 * generated output. `<task>-response.json` is
 * the task's response for every outcome, the schema `index.json` and the
 * manifest name for the task.
 *
 * Bodies that two tasks share follow the same naming
 * (`media-buy/media-buy-commitment-completed.json`, `-failed.json`, ...), and
 * the build generates their response (`media-buy-commitment-response.json`)
 * the same way: every `<name>-completed.json` in the tree gets a
 * `<name>-response.json`.
 *
 * Generated documents are read like source documents: `readSourceSchemaDocument`
 * returns the file on disk, or the generated document at that path. The flat
 * tree, the bundled tree and the MCP projection publish them.
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_SOURCE_DIR = path.join(__dirname, '..', 'static', 'schemas', 'source');
const PROTOCOL_ENVELOPE_REF = '/schemas/core/protocol-envelope.json';
const COMPLETED_STATUS = 'completed';
const COMPLETED_BODY_SUFFIX = '-completed.json';
const TASK_RESPONSE_SUFFIX = '-response.json';
// Root annotations of the completed body that describe the task response as
// a whole, so the generated response carries them too.
const TASK_ANNOTATIONS = ['deprecated', 'x-status', 'x-added-in', 'x-deprecated-in'];
// The statuses each task's response admitted before the bodies were split.
const ADMITTED_STATUSES = readJson(path.join(__dirname, 'task-response-statuses.json'));
// Rules a response states about envelope fields for one status, keyed by
// `<protocol>/<task>` and the status of the body they go with. The envelope
// is composed only at the response root, so these rules live beside the
// generator, not in the bodies.
const STATUS_RULES = readJson(path.join(__dirname, 'task-response-rules.json')).rules;
const RULE_KEYWORDS = new Set(['required', 'not', 'if', 'then', 'else']);

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** The task statuses, or null for a tree without the task-status enum (a test fixture, say). */
function taskStatuses(sourceDir) {
  const file = path.join(sourceDir, 'enums', 'task-status.json');
  return fs.existsSync(file) ? readJson(file).enum : null;
}

/** Source-relative path of a task's completed body (`media-buy/create-media-buy-completed.json`). */
function completedBodyRel(protocol, toolBase) {
  return `${protocol}/${toolBase}${COMPLETED_BODY_SUFFIX}`;
}

/** Source-relative path of a task's generated response (`media-buy/create-media-buy-response.json`). */
function taskResponseRel(protocol, toolBase) {
  return `${protocol}/${toolBase}${TASK_RESPONSE_SUFFIX}`;
}

/**
 * The status bodies of a task, in task-status enum order: each entry names a
 * status and, in `schema`, the source-relative path of its body. A status
 * without a body is left out, and a tree without the task-status enum has
 * none. `toolBase` is the kebab-case task name (`create-media-buy`).
 */
function taskStatusSchemas(sourceDir, protocol, toolBase) {
  const statuses = taskStatuses(sourceDir);
  if (!statuses) return [];
  const out = [];
  for (const status of statuses) {
    const names = status === COMPLETED_STATUS
      ? [`${toolBase}${COMPLETED_BODY_SUFFIX}`]
      : [`${toolBase}-async-response-${status}.json`, `${toolBase}-${status}.json`];
    const found = names.filter((name) => fs.existsSync(path.join(sourceDir, protocol, name)));
    if (found.length > 1) {
      throw new Error(`${protocol}/${toolBase}: status ${status} has more than one body: ${found.join(', ')}`);
    }
    if (status === COMPLETED_STATUS && !found.length) {
      throw new Error(`${protocol}/${toolBase}: no completed body (${toolBase}${COMPLETED_BODY_SUFFIX})`);
    }
    if (found.length) out.push({ status, schema: `${protocol}/${found[0]}` });
  }
  return out;
}

/**
 * The envelope-field rule for one body of a task, checked: a JSON Schema
 * using only `required`, `not`, `if`, `then` and `else` (a `then` or `else`
 * may also constrain body fields through `properties`). It names an envelope
 * field, and the names it requires or excludes outside an `if` and outside
 * `properties` are envelope fields. Null when the body has none.
 */
function statusRule(sourceDir, protocol, toolBase, status) {
  const rule = (STATUS_RULES[`${protocol}/${toolBase}`] || {})[status];
  if (rule === undefined) return null;
  const where = `scripts/task-response-rules.json ${protocol}/${toolBase} ${status}`;
  const envelope = envelopeFieldNames(sourceDir);
  (function check(node, at, consequent) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) throw new Error(`${where}${at}: not a schema object`);
    for (const key of Object.keys(node)) {
      if (!RULE_KEYWORDS.has(key) && !(consequent && key === 'properties')) {
        throw new Error(`${where}${at}: keyword ${key} is not one of ${[...RULE_KEYWORDS].join(', ')}`);
      }
    }
    for (const name of node.required || []) {
      if (!envelope.has(name)) throw new Error(`${where}${at}: ${name} is not an envelope field`);
    }
    if ('not' in node) check(node.not, `${at}/not`, false);
    for (const key of ['then', 'else']) if (key in node) check(node[key], `${at}/${key}`, true);
    if ('if' in node && !('then' in node || 'else' in node)) throw new Error(`${where}${at}: an if with no then or else`);
  })(rule, '', false);
  const names = (function collect(node, out) {
    if (Array.isArray(node)) node.forEach((item) => collect(item, out));
    else if (node && typeof node === 'object') {
      (Array.isArray(node.required) ? node.required : []).forEach((name) => out.add(name));
      Object.keys(node.properties || {}).forEach((name) => out.add(name));
      Object.values(node).forEach((value) => collect(value, out));
    }
    return out;
  })(rule, new Set());
  if (![...names].some((name) => envelope.has(name))) throw new Error(`${where}: names no envelope field, so it belongs in the body`);
  return rule;
}

/** The names the protocol envelope declares, its composed schemas included. */
function envelopeFieldNames(sourceDir) {
  const names = new Set();
  const seen = new Set();
  (function collect(ref) {
    if (seen.has(ref)) return;
    seen.add(ref);
    const schema = readJson(path.join(sourceDir, ...ref.slice('/schemas/'.length).split('/')));
    Object.keys(schema.properties || {}).forEach((name) => names.add(name));
    for (const member of schema.allOf || []) if (member && typeof member.$ref === 'string') collect(member.$ref);
  })(PROTOCOL_ENVELOPE_REF);
  return names;
}

/**
 * The body a status body stands for: itself, or, for a body that only
 * composes another whole body (`allOf` of one `$ref`, as a task whose failed
 * body is another task's), that body, followed to the end.
 */
function aliasTarget(sourceDir, rel, seen = new Set()) {
  if (seen.has(rel)) return rel;
  seen.add(rel);
  const body = readJson(path.join(sourceDir, ...rel.split('/')));
  const own = Object.keys(body).filter((key) => !['$schema', '$id', 'title', 'description', '$comment', 'examples', 'allOf'].includes(key) && !key.startsWith('x-'));
  const members = Array.isArray(body.allOf) ? body.allOf : [];
  if (own.length || members.length !== 1 || typeof members[0].$ref !== 'string' || members[0].$ref.includes('#')) return rel;
  return aliasTarget(sourceDir, members[0].$ref.slice('/schemas/'.length), seen);
}

function titleCase(toolBase) {
  return toolBase.split('-').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

/** The generated response of one task, or of a body family that tasks share. */
function buildTaskResponseSchema(sourceDir, protocol, toolBase) {
  const toolName = toolBase.replace(/-/g, '_');
  const isTask = fs.existsSync(path.join(sourceDir, protocol, `${toolBase}-request.json`));
  const subject = isTask ? `${toolName} response` : `response composed from the shared ${toolBase} bodies`;
  const statuses = taskStatusSchemas(sourceDir, protocol, toolBase);
  const withBody = new Set(statuses.map(({ status }) => status));
  const before = ADMITTED_STATUSES[`${protocol}/${toolBase}`] || { admitted: [], open: {} };
  const admittedBefore = new Set(before.admitted);
  const openBefore = new Map(Object.entries(before.open));
  const branchStatuses = taskStatuses(sourceDir).filter((status) => withBody.has(status) || admittedBefore.has(status));
  // The body that holds each kind of content the response admitted openly:
  // its success content is the completed body, an error branch's content the
  // failed body (or the completed body, for a task without one).
  const ownRequired = (rel) => {
    const body = readJson(path.join(sourceDir, ...aliasTarget(sourceDir, rel).split('/')));
    return (Array.isArray(body.required) ? body.required : []).filter((name) => name !== 'status');
  };
  const bodyOf = (status) => statuses.find((entry) => entry.status === status)?.schema;
  const contentBody = { completed: bodyOf('completed'), failed: bodyOf('failed') || bodyOf('completed') };
  const completed = readJson(path.join(sourceDir, ...completedBodyRel(protocol, toolBase).split('/')));
  // `declared` content: the response's declared properties and no
  // requirement, for statuses the response left to an `else` that required
  // nothing. Each property is the completed body's declaration. Like every
  // body, it leaves the envelope fields to the response root, which composes
  // the envelope.
  const declaredMember = {
    properties: Object.fromEntries(Object.keys(completed.properties || {}).map((name) => [
      name, { $ref: `/schemas/${bodyOf('completed')}#/properties/${name.replace(/~/g, '~0').replace(/\//g, '~1')}` },
    ])),
  };
  // A body is composed by reference, with the envelope-field rule for its
  // status (scripts/task-response-rules.json) conjoined wherever it appears.
  const statusOfBody = new Map(statuses.map(({ status, schema }) => [schema, status]));
  const rules = new Map(statuses.map(({ status }) => [status, statusRule(sourceDir, protocol, toolBase, status)]));
  for (const status of Object.keys(STATUS_RULES[`${protocol}/${toolBase}`] || {})) {
    if (!rules.has(status)) throw new Error(`scripts/task-response-rules.json ${protocol}/${toolBase}: no ${status} body`);
  }
  const memberOf = (schema) => {
    if (typeof schema !== 'string') return schema;
    const rule = rules.get(statusOfBody.get(schema));
    return rule ? { allOf: [{ $ref: `/schemas/${schema}` }], ...rule } : { $ref: `/schemas/${schema}` };
  };
  const contentLabel = (kind) => (kind === 'declared' ? `${bodyOf('completed')} (declared properties)` : contentBody[kind]);
  // The completed body is titled `<Task> - Completed`; the task response
  // takes the task's response title, `<Task> Response`.
  const branchTitle = titleCase(toolBase);
  const title = typeof completed.title === 'string' && completed.title.includes(' - Completed')
    ? completed.title.replace(' - Completed', ' Response')
    : `${branchTitle} Response`;
  const annotations = Object.fromEntries(TASK_ANNOTATIONS.filter((key) => key in completed).map((key) => [key, completed[key]]));
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: `/schemas/${taskResponseRel(protocol, toolBase)}`,
    title,
    description: `Every ${subject}, discriminated by the envelope \`status\`. `
      + 'Generated by the schema build from the status bodies: one branch per status that has a body or that the '
      + 'response admitted before the bodies were split, with `status` set to the branch\'s value. '
      + 'A status without a branch is not valid here. The response composes the protocol envelope at its root; '
      + `status bodies: `
      + `${statuses.map(({ status, schema }) => `${status} (${schema})`).join(', ')}.`
      + (openBefore.size
        ? ` A status the response admitted without pinning it (${branchStatuses.filter((status) => openBefore.has(status)).join(', ')}) `
          + 'also composes the body that holds the content it admitted then.'
        : ''),
    ...annotations,
    type: 'object',
    // Like every task response before the bodies were split, the response
    // composes the protocol envelope at its root; the completed and other
    // non-lifecycle status bodies leave it to this root.
    allOf: [{ $ref: PROTOCOL_ENVELOPE_REF }],
    discriminator: { propertyName: 'status' },
    oneOf: branchStatuses.map((status) => {
      const own = statuses.find((entry) => entry.status === status);
      const kinds = openBefore.get(status) || (own ? [] : ['completed']);
      const declaredOnly = kinds.includes('declared');
      const members = [...new Set([...(own ? [own.schema] : []), ...kinds.filter((kind) => kind !== 'declared').map((kind) => contentBody[kind])])]
        .map(memberOf);
      if (declaredOnly) members.push(declaredMember);
      return {
        title: `${branchTitle} ${status}`,
        ...(own && members.length === 1
          ? { allOf: members }
          : { anyOf: members }),
        properties: { status: { type: 'string', const: status } },
        // The names the status's own body requires at its root (the failed
        // body's errors, say) hold for every response with that status,
        // unless the response required nothing of the status.
        required: ['status', ...(own && !declaredOnly ? ownRequired(own.schema) : [])],
      };
    }),
    'x-generated': {
      by: 'scripts/task-responses.cjs',
      status_schemas: Object.fromEntries(statuses.map(({ status, schema }) => [status, schema])),
      ...([...rules.values()].some(Boolean) ? { status_rules: Object.fromEntries([...rules].filter(([, rule]) => rule)) } : {}),
      ...(openBefore.size ? { open_statuses: Object.fromEntries(branchStatuses.filter((status) => openBefore.has(status)).map((status) => [status, openBefore.get(status).map(contentLabel)])) } : {}),
    },
  };
}

const generatedBySourceDir = new Map();

/**
 * The documents the build generates for a source tree, keyed by
 * source-relative path: one response per completed body, so one per task
 * and one per body family that tasks share. Empty for a tree without the
 * protocol envelope or the task-status enum, such as a test fixture.
 */
function generatedSchemaDocuments(sourceDir) {
  const key = path.resolve(sourceDir);
  if (!generatedBySourceDir.has(key)) {
    const documents = new Map();
    generatedBySourceDir.set(key, documents);
    const usable = [PROTOCOL_ENVELOPE_REF, '/schemas/enums/task-status.json']
      .every((ref) => fs.existsSync(path.join(key, ref.slice('/schemas/'.length))));
    if (usable) {
      for (const entry of fs.readdirSync(key, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) continue;
        const names = fs.readdirSync(path.join(key, entry.name)).filter((name) => name.endsWith(COMPLETED_BODY_SUFFIX)).sort();
        for (const name of names) {
          const toolBase = name.slice(0, -COMPLETED_BODY_SUFFIX.length);
          const rel = taskResponseRel(entry.name, toolBase);
          if (fs.existsSync(path.join(key, rel))) {
            throw new Error(`${rel} is generated from ${entry.name}/${name}; remove the file on disk`);
          }
          documents.set(rel, buildTaskResponseSchema(key, entry.name, toolBase));
        }
      }
    }
  }
  return generatedBySourceDir.get(key);
}

/**
 * The generated response for one source-relative path (`<protocol>/<task>-response.json`),
 * built from the task's status bodies, or undefined when the path names no
 * task's generated response (a response document on disk, for example).
 * Needs only the source tree, not the tool manifest, so a reader that cannot
 * load the build (no installed dependencies) uses it.
 */
function taskResponseSchemaFor(sourceDir, rel) {
  const match = /^([^/]+)\/(.+)-response\.json$/.exec(rel);
  if (!match) return undefined;
  const [, protocol, toolBase] = match;
  if (fs.existsSync(path.join(sourceDir, rel))) return undefined;
  if (!fs.existsSync(path.join(sourceDir, protocol, `${toolBase}${COMPLETED_BODY_SUFFIX}`))) return undefined;
  if (!taskStatuses(sourceDir)) return undefined;
  return buildTaskResponseSchema(sourceDir, protocol, toolBase);
}

/** The generated document at an absolute path in a source tree, or undefined. */
function generatedSchemaAt(filePath, sourceDir) {
  const rel = path.relative(path.resolve(sourceDir), path.resolve(filePath)).split(path.sep).join('/');
  if (!rel.endsWith(TASK_RESPONSE_SUFFIX)) return undefined;
  return generatedSchemaDocuments(sourceDir).get(rel);
}

const ruledBodiesBySourceDir = new Map();

/**
 * Every status body with an envelope-field rule (scripts/task-response-rules.json),
 * as `Map(source-relative body path -> { rule, task })`, where `task` holds
 * the source-relative paths of all of that task's status bodies. Empty for a
 * tree without the task-status enum or without the tasks the rules name.
 */
function ruledBodies(sourceDir) {
  const key = path.resolve(sourceDir);
  if (!ruledBodiesBySourceDir.has(key)) {
    const bodies = new Map();
    ruledBodiesBySourceDir.set(key, bodies);
    if (taskStatuses(key) && fs.existsSync(path.join(key, ...PROTOCOL_ENVELOPE_REF.slice('/schemas/'.length).split('/')))) {
      for (const [task, byStatus] of Object.entries(STATUS_RULES)) {
        const [protocol, toolBase] = task.split('/');
        if (!fs.existsSync(path.join(key, protocol, `${toolBase}${COMPLETED_BODY_SUFFIX}`))) continue;
        const statuses = taskStatusSchemas(key, protocol, toolBase);
        const taskBodies = new Set(statuses.map(({ schema }) => schema));
        for (const { status, schema } of statuses) {
          if (byStatus[status] !== undefined) bodies.set(schema, { rule: statusRule(key, protocol, toolBase, status), task: taskBodies });
        }
      }
    }
  }
  return ruledBodiesBySourceDir.get(key);
}

/**
 * The sites in one source document where a schema outside a task's own
 * bodies composes a body that has an envelope-field rule: whole-document
 * `$ref`s to the body, as `{ pointer, body }`. The registry (index.json)
 * lists schemas and composes none. The generated task responses carry the
 * rules already.
 */
function statusRuleSites(schema, rel, sourceDir) {
  const bodies = ruledBodies(sourceDir);
  const sites = [];
  if (!bodies.size || rel === 'index.json') return sites;
  (function walk(node, pointer) {
    if (Array.isArray(node)) return node.forEach((item, index) => walk(item, `${pointer}/${index}`));
    if (!node || typeof node !== 'object') return;
    if (typeof node.$ref === 'string' && node.$ref.startsWith('/schemas/') && !node.$ref.includes('#')) {
      const body = node.$ref.slice('/schemas/'.length);
      const ruled = bodies.get(body);
      if (ruled && !ruled.task.has(rel)) sites.push({ pointer, body });
    }
    for (const [key, value] of Object.entries(node)) walk(value, `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`);
  })(schema, '');
  return sites;
}

/**
 * A source document as the build publishes it: every site where it composes
 * a status body that has an envelope-field rule conjoins that rule with the
 * body (`{ allOf: [{ $ref: body }], ...rule }`, keeping the site's other
 * keywords), as the generated task responses do. The rules have one source,
 * scripts/task-response-rules.json; a document with no such site is returned
 * as written.
 */
function withStatusRules(schema, rel, sourceDir) {
  const sites = statusRuleSites(schema, rel, sourceDir);
  if (!sites.length) return schema;
  const bodies = ruledBodies(sourceDir);
  const out = structuredClone(schema);
  for (const { pointer } of sites) {
    const segments = pointer.split('/').slice(1).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
    const parent = segments.slice(0, -1).reduce((node, segment) => node[segment], out);
    const last = segments[segments.length - 1];
    const site = segments.length ? parent[last] : out;
    const { $ref, ...rest } = site;
    const replaced = { ...rest, allOf: [{ $ref }, ...(rest.allOf || [])], ...bodies.get($ref.slice('/schemas/'.length)).rule };
    if (segments.length) parent[last] = replaced;
    else return replaced;
  }
  return out;
}

/**
 * A source document as the release publishes it: the generated document at
 * that path, or the file on disk with the envelope-field rules attached
 * where it composes a ruled body (see `withStatusRules`).
 */
function readSourceSchemaDocument(filePath, sourceDir) {
  if (!fs.existsSync(filePath)) {
    const generated = generatedSchemaAt(filePath, sourceDir);
    if (generated) return structuredClone(generated);
  }
  const schema = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const rel = path.relative(path.resolve(sourceDir), path.resolve(filePath)).split(path.sep).join('/');
  return rel.startsWith('..') ? schema : withStatusRules(schema, rel, sourceDir);
}

/**
 * A JSON file as written, or, for a path in the repository's source tree that
 * the build generates, the generated document: a drop-in for
 * `JSON.parse(fs.readFileSync(file, 'utf8'))` that also serves every task's
 * `<task>-response.json`.
 */
function readSchemaFile(filePath) {
  return readSourceSchemaDocument(filePath, DEFAULT_SOURCE_DIR);
}

/** True when a source document exists on disk or is generated by the build. */
function sourceSchemaExists(filePath, sourceDir) {
  return fs.existsSync(filePath) || generatedSchemaAt(filePath, sourceDir) !== undefined;
}

module.exports = {
  COMPLETED_BODY_SUFFIX,
  aliasTarget,
  TASK_RESPONSE_SUFFIX,
  buildTaskResponseSchema,
  completedBodyRel,
  generatedSchemaDocuments,
  readSchemaFile,
  readSourceSchemaDocument,
  ruledBodies,
  sourceSchemaExists,
  statusRuleSites,
  withStatusRules,
  taskResponseRel,
  taskResponseSchemaFor,
  taskStatusSchemas,
};
