const assert = require("node:assert/strict");
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { readdirSync } = require("node:fs");
const { join, resolve } = require("node:path");
const test = require("node:test");
const semver = require("semver");

const {
  pruneRuntimeArtifacts,
  retainedTrainingSchemaVersions,
  runtimeArtifactManifest,
  runtimeSandboxSchemaVersions,
  verifyRequiredArtifacts,
  protocolOffloadCandidates,
  verifyProtocolOffloads,
} = require("../scripts/prune-runtime-artifacts.cjs");

const repoRoot = resolve(__dirname, "..");

function writeJson(path, value) {
  mkdirSync(resolve(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writeArtifact(root, kind, version, marker = "index.json") {
  const dir = join(root, "dist", kind, version);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, marker), `${kind}:${version}\n`);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "adcp-runtime-artifacts-"));
  writeJson(join(root, "package.json"), { name: "adcontextprotocol" });
  writeJson(join(root, "static", "compliance", "published-versions.json"), {
    schema_version: 1,
    published_versions: ["3.1.1"],
  });
  writeJson(join(root, "docs.json"), {
    navigation: {
      versions: [{ version: "3.1", default: true, groups: ["dist/docs/3.1.2/intro"] }],
    },
  });
  mkdirSync(join(root, "server", "src", "training-agent"), { recursive: true });
  writeFileSync(
    join(root, "server", "src", "training-agent", "schema-compat.ts"),
    "export const RETAINED_SCHEMA_BUNDLES = Object.freeze({ '3.1-beta.1': '3.1.0-beta.1' });\n",
  );
  mkdirSync(join(root, "server", "src", "training-agent", "creative33"), { recursive: true });
  writeFileSync(
    join(root, "server", "src", "training-agent", "creative33", "catalog.ts"),
    "export const CREATIVE33_SCHEMA_VERSION = '3.1.0-beta.1';\n",
  );
  writeFileSync(
    join(root, "server", "src", "training-agent", "candidate-version.ts"),
    "export const TRAINING_AGENT_HOSTED_PREVIEW = undefined;\n",
  );

  for (const version of ["3.1.0-beta.1", "3.1.0-beta.2", "3.1.1", "3.1.2"]) {
    writeArtifact(root, "schemas", version);
  }
  for (const version of ["3.1.0-beta.2", "3.1.1", "3.1.2"]) {
    writeArtifact(root, "compliance", version);
  }
  writeArtifact(root, "schemas", "latest");
  writeArtifact(root, "compliance", "latest");
  mkdirSync(join(root, "dist", "docs", "3.1.2"), { recursive: true });
  writeFileSync(join(root, "dist", "docs", "3.1.2", "intro.mdx"), "docs sentinel\n");
  mkdirSync(join(root, "dist", "protocol"), { recursive: true });
  writeFileSync(join(root, "dist", "protocol", "latest.tgz"), "latest protocol\n");
  writeFileSync(join(root, "dist", "protocol", "latest.tgz.sha256"), "checksum\n");
  writeFileSync(join(root, "dist", "protocol", "3.0.0.tgz"), "release sentinel\n");
  for (const version of ["3.0.0", "3.1.1"]) {
    writeFileSync(join(root, "dist", "protocol", `${version}.tgz`), `${version} archive\n`);
    for (const suffix of ["sha256", "sig", "crt"]) {
      writeFileSync(join(root, "dist", "protocol", `${version}.tgz.${suffix}`), `${version} ${suffix}\n`);
    }
  }
  writeJson(join(root, "dist", "schemas", "index.json"), {
    latest: "3.1.2",
    latest_stable: "3.1.2",
    aliases: { v3: "3.1.2", "v3.1": "3.1.2" },
    latest_by_major: { 3: "3.1.2" },
    latest_by_minor: { "3.1": "3.1.2" },
    versions: [
      { version: "3.1.2" },
      { version: "3.1.1" },
      { version: "3.1.0-beta.2" },
      { version: "3.1.0-beta.1" },
    ],
  });
  return root;
}

test("runtime closure includes every hosted compliance bundle and paired schema", () => {
  const manifest = runtimeArtifactManifest(repoRoot);
  const published = JSON.parse(
    readFileSync(join(repoRoot, "static", "compliance", "published-versions.json")),
  ).published_versions;

  for (const version of published) {
    assert.ok(manifest.published.has(version), `missing compliance ${version}`);
    assert.notEqual(manifest.hosted.has(version), manifest.superseded.has(version), version);
    if (manifest.superseded.has(version)) continue;
    assert.ok(manifest.schemaVersions.has(version), `missing schema ${version}`);
    assert.ok(existsSync(join(repoRoot, "dist", "compliance", version, "index.json")));
    assert.ok(existsSync(join(repoRoot, "dist", "schemas", version, "index.json")));
  }
  for (const version of manifest.schemaVersions) {
    assert.ok(
      existsSync(join(repoRoot, "dist", "schemas", version, "index.json")),
      `missing required runtime schema ${version}`,
    );
  }
  for (const version of manifest.docs) {
    assert.ok(
      existsSync(join(repoRoot, "dist", "docs", version)),
      `missing required runtime docs ${version}`,
    );
  }
  for (const version of manifest.trainingSchemas) assert.ok(manifest.schemaVersions.has(version));
});

test("runtime pruning removes only unrequired build-stage versions", () => {
  const root = fixture();
  try {
    const docsBefore = readFileSync(join(root, "dist", "docs", "3.1.2", "intro.mdx"));
    const protocolBefore = readFileSync(join(root, "dist", "protocol", "3.0.0.tgz"));
    const complianceBefore = readFileSync(
      join(root, "dist", "compliance", "3.1.0-beta.2", "index.json"),
    );
    const result = pruneRuntimeArtifacts(root);

    assert.deepEqual(result.schemasRemoved, ["3.1.0-beta.2"]);
    assert.ok(existsSync(join(root, "dist", "schemas", "3.1.0-beta.1", "index.json")));
    assert.ok(existsSync(join(root, "dist", "schemas", "3.1.1", "index.json")));
    assert.ok(existsSync(join(root, "dist", "schemas", "3.1.2", "index.json")));
    assert.ok(existsSync(join(root, "dist", "compliance", "3.1.1", "index.json")));
    assert.ok(existsSync(join(root, "dist", "compliance", "3.1.2", "index.json")));
    assert.ok(existsSync(join(root, "dist", "compliance", "3.1.0-beta.2", "index.json")));
    assert.deepEqual(
      readFileSync(join(root, "dist", "compliance", "3.1.0-beta.2", "index.json")),
      complianceBefore,
    );
    assert.deepEqual(
      readFileSync(join(root, "dist", "docs", "3.1.2", "intro.mdx")),
      docsBefore,
    );
    assert.deepEqual(readFileSync(join(root, "dist", "protocol", "3.0.0.tgz")), protocolBefore);
    assert.deepEqual(
      JSON.parse(readFileSync(join(root, "dist", "schemas", "index.json"))).versions
        .map((entry) => entry.version),
      ["3.1.2", "3.1.1", "3.1.0-beta.1"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runtime closure fails closed when a published hosted schema is absent", () => {
  const root = fixture();
  try {
    rmSync(join(root, "dist", "schemas", "3.1.1"), { recursive: true });
    assert.throws(
      () => verifyRequiredArtifacts(root),
      /Required runtime artifact is missing: .*dist\/schemas\/3\.1\.1\/index\.json/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("training schema discovery fails closed if its shared metadata contract changes", () => {
  const root = fixture();
  try {
    writeFileSync(
      join(root, "server", "src", "training-agent", "schema-compat.ts"),
      "export const RETAINED_SCHEMA_BUNDLES = {};\n",
    );
    assert.throws(
      () => retainedTrainingSchemaVersions(root),
      /must export a nonempty RETAINED_SCHEMA_BUNDLES map/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test("retention follows every training checkpoint even without publication or alias anchors", () => {
  const root = fixture();
  try {
    writeFileSync(join(root, "server", "src", "training-agent", "schema-compat.ts"),
      "export const RETAINED_SCHEMA_BUNDLES = Object.freeze({ '3.2-beta.6': '3.2.0-beta.6', '3.2-rc.7': '3.2.0-rc.7' });\n");
    for (const version of ["3.2.0-beta.6", "3.2.0-rc.7"]) writeArtifact(root, "schemas", version);
    const indexPath = join(root, "dist", "schemas", "index.json");
    const index = JSON.parse(readFileSync(indexPath));
    index.versions.push({ version: "3.2.0-beta.6" }, { version: "3.2.0-rc.7" }); writeJson(indexPath,index);
    const result = pruneRuntimeArtifacts(root);
    assert.deepEqual([...result.manifest.trainingSchemas].sort(), ["3.2.0-beta.6", "3.2.0-rc.7"]);
    for (const version of result.manifest.trainingSchemas) assert.ok(existsSync(join(root, "dist", "schemas", version, "index.json")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("package-only releases are pruned unless another runtime anchor needs them", () => {
  const root = fixture();
  try {
    const manifestPath = join(root, "static", "compliance", "published-versions.json");
    writeJson(manifestPath, { schema_version: 1, published_versions: ["3.1.1"], package_only_versions: ["3.1.0-beta.2", "3.1.2"] });
    assert.deepEqual(pruneRuntimeArtifacts(root).schemasRemoved, ["3.1.0-beta.2"]);
    assert.ok(existsSync(join(root, "dist", "schemas", "3.1.2", "index.json")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("a missing training checkpoint fails before any disposable schemas are pruned", () => {
  const root = fixture();
  try {
    rmSync(join(root, "dist", "schemas", "3.1.0-beta.1"), { recursive: true });
    assert.throws(() => pruneRuntimeArtifacts(root), /Required runtime artifact is missing/);
    assert.ok(existsSync(join(root, "dist", "schemas", "3.1.0-beta.2", "index.json")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("noncanonical training checkpoint mappings fail closed", () => {
  const root = fixture();
  try {
    writeFileSync(join(root, "server", "src", "training-agent", "schema-compat.ts"),
      "export const RETAINED_SCHEMA_BUNDLES = { '3.2-beta.6': '3.2.0-rc.7' };\n");
    assert.throws(() => retainedTrainingSchemaVersions(root), /invalid retained schema mapping/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function cdnServing(root, listed) {
  return async (url, options) => {
    assert.equal(options.redirect, "error");
    assert.ok(options.signal);
    if (url === "https://adcontextprotocol.org/protocol/") {
      return Response.json({ versions: listed.map((name) => ({ tarball: `/protocol/${name}` })) });
    }
    const name = url.replace("https://adcontextprotocol.org/protocol/", "");
    assert.ok(listed.includes(name), `fetched unlisted archive ${name}`);
    return new Response(readFileSync(join(root, "dist", "protocol", name)), {
      headers: { etag: '"0123456789abcdef0123456789abcdef-2"' },
    });
  };
}

test("image-only protocol offload covers required archives and preserves discovery inventory, latest and every sidecar", async () => {
  const root = fixture();
  try {
    const sidecars = ["3.0.0", "3.1.1"].flatMap((version) => ["sha256", "sig", "crt"].map((suffix) =>
      [`${version}.tgz.${suffix}`, readFileSync(join(root, "dist", "protocol", `${version}.tgz.${suffix}`))]));
    // 3.1.1 is a published hosted release; its archive body is still only a download.
    assert.deepEqual(protocolOffloadCandidates(root), ["3.0.0.tgz", "3.1.1.tgz"]);
    const verified = await verifyProtocolOffloads(root, cdnServing(root, ["3.0.0.tgz", "3.1.1.tgz"]));
    assert.deepEqual(verified, ["3.0.0.tgz", "3.1.1.tgz"]);
    const result = pruneRuntimeArtifacts(root, verified);
    assert.deepEqual(result.protocolFilesOffloaded, ["3.0.0.tgz", "3.1.1.tgz"]);
    assert.equal(existsSync(join(root, "dist", "protocol", "3.0.0.tgz")), false);
    assert.equal(existsSync(join(root, "dist", "protocol", "3.1.1.tgz")), false);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "dist", "protocol", ".runtime-offloaded-tarballs.json"))),
      { schema_version: 1, files: ["3.0.0.tgz", "3.1.1.tgz"] });
    assert.equal(readFileSync(join(root, "dist", "protocol", "latest.tgz"), "utf8"), "latest protocol\n");
    for (const [name, before] of sidecars) {
      assert.deepEqual(readFileSync(join(root, "dist", "protocol", name)), before);
    }
    pruneRuntimeArtifacts(root); // Repeated image preparation preserves the offloaded entries.
    assert.deepEqual(JSON.parse(readFileSync(join(root, "dist", "protocol", ".runtime-offloaded-tarballs.json"))).files,
      ["3.0.0.tgz", "3.1.1.tgz"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a required archive R2 does not list yet stays local while listed archives offload", async () => {
  const root = fixture();
  try {
    // A Version Packages build carries the new release's archive before its tag reaches R2.
    const verified = await verifyProtocolOffloads(root, cdnServing(root, ["3.0.0.tgz"]));
    assert.deepEqual(verified, ["3.0.0.tgz"]);
    pruneRuntimeArtifacts(root, verified);
    assert.equal(existsSync(join(root, "dist", "protocol", "3.0.0.tgz")), false);
    assert.equal(readFileSync(join(root, "dist", "protocol", "3.1.1.tgz"), "utf8"), "3.1.1 archive\n");
    assert.deepEqual(JSON.parse(readFileSync(join(root, "dist", "protocol", ".runtime-offloaded-tarballs.json"))),
      { schema_version: 1, files: ["3.0.0.tgz"] });

    // A listed required archive must still match byte for byte.
    const differentRequired = fixture();
    try {
      await assert.rejects(() => verifyProtocolOffloads(differentRequired, (url, options) =>
        url === "https://adcontextprotocol.org/protocol/3.1.1.tgz"
          ? Promise.resolve(new Response("different bytes", { headers: { etag: '"0123456789abcdef0123456789abcdef"' } }))
          : cdnServing(differentRequired, ["3.0.0.tgz", "3.1.1.tgz"])(url, options)),
      /differs from committed bytes/);
    } finally { rmSync(differentRequired, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CDN archive verification rejects unavailable, different and interrupted bodies before pruning", async () => {
  const root = fixture();
  try {
    for (const fetchArtifact of [
      async () => new Response("missing", { status: 404 }),
      async () => new Response("different bytes", { headers: { etag: '"0123456789abcdef0123456789abcdef"' } }),
      async () => new Response(readFileSync(join(root, "dist", "protocol", "3.0.0.tgz")),
        { headers: { etag: 'W/"old-fly-stat"', "fly-request-id": "origin-fallback" } }),
      async () => new Response(readFileSync(join(root, "dist", "protocol", "3.0.0.tgz")),
        { headers: { etag: '"0123456789abcdef0123456789abcdef"', "fly-request-id": "origin-fallback" } }),
      async () => { throw new Error("network interrupted"); },
      async () => new Response("unavailable", { status: 503 }),
    ]) {
      await assert.rejects(() => verifyProtocolOffloads(root, (url, options) =>
        url === "https://adcontextprotocol.org/protocol/"
          ? Promise.resolve(Response.json({ versions: [{ tarball: "/protocol/3.0.0.tgz" }] }))
          : fetchArtifact(url, options), [0, 0]));
      assert.ok(existsSync(join(root, "dist", "protocol", "3.0.0.tgz")));
      assert.ok(existsSync(join(root, "dist", "schemas", "3.1.0-beta.2")));
      assert.equal(existsSync(join(root, "dist", "protocol", ".runtime-offloaded-tarballs.json")), false);
    }
    assert.throws(() => pruneRuntimeArtifacts(root, ["3.9.9.tgz"]), /unknown protocol archive/);
    assert.throws(() => pruneRuntimeArtifacts(root, ["latest.tgz"]), /unknown protocol archive/);
    assert.ok(existsSync(join(root, "dist", "schemas", "3.1.0-beta.2")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a stalled or 5xx CDN request is retried, but a definitive rejection is not", async () => {
  const root = fixture();
  try {
    const serving = cdnServing(root, ["3.0.0.tgz", "3.1.1.tgz"]);
    const calls = new Map();
    // Discovery times out once; one archive answers 503 once, then succeeds.
    const flaky = (url, options) => {
      const n = (calls.get(url) ?? 0) + 1;
      calls.set(url, n);
      if (n === 1 && url === "https://adcontextprotocol.org/protocol/") {
        return Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      }
      if (n === 1 && url.endsWith("/3.1.1.tgz")) return Promise.resolve(new Response("busy", { status: 503 }));
      return serving(url, options);
    };
    assert.deepEqual(await verifyProtocolOffloads(root, flaky, [0, 0]), ["3.0.0.tgz", "3.1.1.tgz"]);
    assert.equal(calls.get("https://adcontextprotocol.org/protocol/"), 2);
    assert.equal(calls.get("https://adcontextprotocol.org/protocol/3.1.1.tgz"), 2);

    // Different bytes are an answer, not a stall: one request, then fail.
    let archiveCalls = 0;
    await assert.rejects(() => verifyProtocolOffloads(root, (url, options) => {
      if (!url.endsWith("/3.0.0.tgz")) return serving(url, options);
      archiveCalls += 1;
      return Promise.resolve(new Response("different bytes", { headers: { etag: '"0123456789abcdef0123456789abcdef"' } }));
    }, [0, 0]), /differs from committed bytes/);
    assert.equal(archiveCalls, 1);

    // A stall that never clears gives up after one try per delay plus the first.
    let stalls = 0;
    await assert.rejects(() => verifyProtocolOffloads(root, () => {
      stalls += 1;
      return Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    }, [0, 0]), /aborted due to timeout/);
    assert.equal(stalls, 3);
    assert.ok(existsSync(join(root, "dist", "protocol", "3.0.0.tgz")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a committed candidate superseded without publication stays local without a runtime anchor", async () => {
  const root = fixture();
  try {
    // 3.0.5 is neither hosted nor listed by R2: it was never published.
    writeFileSync(join(root, "dist", "protocol", "3.0.5.tgz"), "3.0.5 archive\n");
    const serving = cdnServing(root, ["3.0.0.tgz", "3.1.1.tgz"]);
    await assert.rejects(() => verifyProtocolOffloads(root, serving, [0, 0]), /absent from R2 discovery/);

    const indexPath = join(root, "dist", "schemas", "index.json");
    const index = JSON.parse(readFileSync(indexPath, "utf8"));
    index.versions.push({ version: "3.0.5", stability: "unpublished", published: false });
    writeJson(indexPath, index);
    const verified = await verifyProtocolOffloads(root, serving, [0, 0]);
    assert.deepEqual(verified, ["3.0.0.tgz", "3.1.1.tgz"]);
    pruneRuntimeArtifacts(root, verified);
    assert.equal(readFileSync(join(root, "dist", "protocol", "3.0.5.tgz"), "utf8"), "3.0.5 archive\n");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("R2 discovery must list every archive outside the required closure and cannot be a Fly fallback", async () => {
  const root = fixture();
  try {
    await assert.rejects(() => verifyProtocolOffloads(root, async () => Response.json({ versions: [] })),
      /absent from R2 discovery/);
    await assert.rejects(() => verifyProtocolOffloads(root, async () => Response.json({
      versions: [{ tarball: "/protocol/3.0.0.tgz" }],
    }, { headers: { "fly-request-id": "origin" } })), /R2 protocol discovery unavailable/);
    assert.ok(existsSync(join(root, "dist", "protocol", "3.0.0.tgz")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("malformed offload inventory and missing sidecars fail before any pruning", () => {
  const root = fixture();
  try {
    writeJson(join(root, "dist", "protocol", ".runtime-offloaded-tarballs.json"),
      { schema_version: 1, files: ["../3.0.0.tgz"] });
    assert.throws(() => pruneRuntimeArtifacts(root), /Invalid runtime protocol offload inventory/);
    rmSync(join(root, "dist", "protocol", ".runtime-offloaded-tarballs.json"));
    rmSync(join(root, "dist", "protocol", "3.0.0.tgz.sha256"));
    assert.throws(() => pruneRuntimeArtifacts(root, ["3.0.0.tgz"]), /Required protocol checksum is missing/);
    assert.ok(existsSync(join(root, "dist", "schemas", "3.1.0-beta.2")));
    assert.ok(existsSync(join(root, "dist", "protocol", "3.0.0.tgz")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the repository keep set holds every GA, runtime anchor and 3.3.0-rc.3; only superseded prereleases leave", () => {
  const manifest = runtimeArtifactManifest(repoRoot);
  const schemaIndex = JSON.parse(readFileSync(join(repoRoot, "dist", "schemas", "index.json")));
  const aliasTargets = [
    ...Object.values(schemaIndex.aliases),
    schemaIndex.latest,
    schemaIndex.latest_stable,
    ...Object.values(schemaIndex.latest_by_major ?? {}),
    ...Object.values(schemaIndex.latest_by_minor ?? {}),
  ];
  const mustKeep = new Set([
    ...[...manifest.published].filter((version) => semver.prerelease(version) === null),
    ...aliasTargets,
    ...manifest.docs,
    ...manifest.trainingSchemas,
    "3.3.0-rc.3",
  ]);
  for (const version of mustKeep) {
    assert.ok(manifest.schemaVersions.has(version), `runtime schema closure dropped ${version}`);
    assert.equal(manifest.superseded.has(version), false, `${version} must not be superseded`);
    if (manifest.published.has(version)) assert.ok(manifest.hosted.has(version), `${version} must stay hosted`);
  }
  assert.ok(manifest.superseded.size > 0, "the 3.1 and 3.3 prereleases are superseded");
  for (const version of manifest.superseded) {
    const parsed = semver.parse(version);
    assert.ok(parsed.prerelease.length > 0, `${version} is not a prerelease`);
    assert.ok(manifest.hosted.has(`${parsed.major}.${parsed.minor}.${parsed.patch}`), `${version} has no hosted GA`);
    assert.equal(manifest.schemaVersions.has(version), false, `${version} must leave the runtime schemas`);
  }
});

function writeSupersessionFixture() {
  const root = fixture();
  // 3.1.0 has shipped. Its beta.2 is superseded with no anchor; rc.1 is a docs
  // snapshot, rc.2 a schema alias target and beta.1 a training bundle. 3.1.0-rc.0
  // was never hosted but is superseded too. 4.0 has no GA yet, and 3.2.0 was
  // never published, so neither prerelease line is superseded.
  writeJson(join(root, "static", "compliance", "published-versions.json"), {
    schema_version: 1,
    published_versions: ["3.1.0", "3.1.0-beta.2", "3.1.0-rc.1", "3.1.0-rc.2", "3.1.1", "4.0.0-beta.1"],
  });
  writeJson(join(root, "docs.json"), {
    navigation: {
      versions: [
        { version: "3.1", default: true, groups: ["dist/docs/3.1.2/intro"] },
        { version: "3.1 preview", groups: ["dist/docs/3.1.0-rc.1/intro"] },
      ],
    },
  });
  mkdirSync(join(root, "dist", "docs", "3.1.0-rc.1"), { recursive: true });
  for (const version of ["3.1.0", "3.1.0-rc.1", "3.1.0-rc.2", "4.0.0-beta.1"]) {
    writeArtifact(root, "schemas", version);
  }
  for (const version of ["3.1.0", "3.1.0-rc.0", "3.1.0-rc.1", "3.1.0-rc.2", "3.2.0-rc.5", "4.0.0-beta.1"]) {
    writeArtifact(root, "compliance", version);
  }
  const indexPath = join(root, "dist", "schemas", "index.json");
  const index = JSON.parse(readFileSync(indexPath));
  index.aliases["v3.1-rc"] = "3.1.0-rc.2";
  index.versions.push(
    { version: "3.1.0" }, { version: "3.1.0-rc.1" }, { version: "3.1.0-rc.2" }, { version: "4.0.0-beta.1" },
  );
  writeJson(indexPath, index);
  return root;
}

test("superseded prereleases leave the image; anchors, every GA and an unshipped line stay", () => {
  const root = writeSupersessionFixture();
  try {
    const result = pruneRuntimeArtifacts(root);
    assert.deepEqual([...result.manifest.superseded], ["3.1.0-beta.2"]);
    assert.deepEqual(result.schemasRemoved, ["3.1.0-beta.2"]);
    assert.deepEqual(result.complianceRemoved, ["3.1.0-beta.2", "3.1.0-rc.0"]);
    for (const version of ["3.1.0", "3.1.0-beta.1", "3.1.0-rc.1", "3.1.0-rc.2", "3.1.1", "3.1.2", "4.0.0-beta.1"]) {
      assert.ok(existsSync(join(root, "dist", "schemas", version, "index.json")), `schema ${version}`);
    }
    for (const version of ["3.1.0", "3.1.0-rc.1", "3.1.0-rc.2", "3.1.1", "3.1.2", "3.2.0-rc.5", "4.0.0-beta.1"]) {
      assert.ok(existsSync(join(root, "dist", "compliance", version, "index.json")), `compliance ${version}`);
    }
    for (const kind of ["schemas", "compliance"]) {
      assert.equal(existsSync(join(root, "dist", kind, "3.1.0-beta.2")), false, `${kind} 3.1.0-beta.2`);
    }
    assert.equal(existsSync(join(root, "dist", "compliance", "3.1.0-rc.0")), false);
    assert.ok(!JSON.parse(readFileSync(join(root, "dist", "schemas", "index.json"))).versions
      .some((entry) => entry.version === "3.1.0-beta.2"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a future GA retires its prerelease line only once its own trees are in place", () => {
  const root = writeSupersessionFixture();
  try {
    const manifestPath = join(root, "static", "compliance", "published-versions.json");
    const manifest = JSON.parse(readFileSync(manifestPath));
    manifest.published_versions.push("4.0.0");
    writeJson(manifestPath, manifest);
    // 4.0.0 registered without its bundles: fail before pruning 4.0.0-beta.1.
    assert.throws(() => pruneRuntimeArtifacts(root), /Required runtime artifact is missing: .*4\.0\.0\//);
    for (const kind of ["schemas", "compliance"]) {
      assert.ok(existsSync(join(root, "dist", kind, "4.0.0-beta.1", "index.json")));
    }

    writeArtifact(root, "schemas", "4.0.0");
    writeArtifact(root, "compliance", "4.0.0");
    const indexPath = join(root, "dist", "schemas", "index.json");
    const index = JSON.parse(readFileSync(indexPath));
    index.versions.push({ version: "4.0.0" });
    writeJson(indexPath, index);
    const result = pruneRuntimeArtifacts(root);
    assert.deepEqual([...result.manifest.superseded].sort(), ["3.1.0-beta.2", "4.0.0-beta.1"]);
    assert.ok(existsSync(join(root, "dist", "schemas", "4.0.0", "index.json")));
    assert.ok(existsSync(join(root, "dist", "compliance", "4.0.0", "index.json")));
    for (const kind of ["schemas", "compliance"]) {
      assert.equal(existsSync(join(root, "dist", kind, "4.0.0-beta.1")), false);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an anchored superseded prerelease stays hosted with both of its trees", () => {
  const root = writeSupersessionFixture();
  try {
    const manifest = runtimeArtifactManifest(root);
    for (const version of ["3.1.0-rc.1", "3.1.0-rc.2"]) {
      assert.ok(manifest.hosted.has(version), `${version} must stay hosted`);
      assert.equal(manifest.superseded.has(version), false);
    }
    rmSync(join(root, "dist", "compliance", "3.1.0-rc.2"), { recursive: true });
    assert.throws(() => verifyRequiredArtifacts(root), /dist\/compliance\/3\.1\.0-rc\.2\/index\.json/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Independent of runtimeArtifactManifest(): find every server call that
// resolves a committed dist/schemas tree by exact version, import the
// constant each one passes, and require the runtime closure to keep it. A new
// reader must be added here, and anchored in prune-runtime-artifacts.cjs,
// before the image can ship without its tree.
const EXACT_SCHEMA_READERS = new Map([
  // resolveRetainedSchemaRoot() with no bundle: RETAINED_SCHEMA_BUNDLE.
  ["server/src/scripts/verify-training-agent-runtime-assets.ts", 4],
  // RETAINED_SCHEMA_BUNDLES entries, the candidate's built `latest` tree and
  // PREVIEW_SCHEMA_BUNDLE.
  ["server/src/training-agent/schema-compat.ts", 3],
  ["server/src/training-agent/creative33/schema.ts", 1],
]);

function serverSourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return serverSourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

test("every runtime exact-version schema reader is in the runtime closure", () => {
  const sites = new Map();
  for (const file of serverSourceFiles(join(repoRoot, "server", "src"))) {
    const source = readFileSync(file, "utf8");
    const calls = source.match(/resolveRetainedSchemaRoot\(/g)?.length ?? 0;
    const declarations = source.match(/export function resolveRetainedSchemaRoot\(/g)?.length ?? 0;
    if (calls - declarations > 0) sites.set(file.slice(repoRoot.length + 1), calls - declarations);
  }
  assert.deepEqual(Object.fromEntries([...sites].sort()), Object.fromEntries([...EXACT_SCHEMA_READERS].sort()),
    "a server path resolves a dist/schemas tree by exact version: anchor its version in "
      + "scripts/prune-runtime-artifacts.cjs and list it in EXACT_SCHEMA_READERS");

  const { require: requireTypeScript } = require("tsx/cjs/api");
  const agent = join(repoRoot, "server", "src", "training-agent");
  const { CREATIVE33_SCHEMA_VERSION } = requireTypeScript(join(agent, "creative33", "catalog.ts"), __filename);
  const { RETAINED_SCHEMA_BUNDLE, RETAINED_SCHEMA_BUNDLES } = requireTypeScript(join(agent, "schema-compat.ts"), __filename);
  const { TRAINING_AGENT_HOSTED_PREVIEW } = requireTypeScript(join(agent, "candidate-version.ts"), __filename);
  const readers = new Set([
    CREATIVE33_SCHEMA_VERSION,
    RETAINED_SCHEMA_BUNDLE,
    ...Object.values(RETAINED_SCHEMA_BUNDLES),
    ...(TRAINING_AGENT_HOSTED_PREVIEW ? [TRAINING_AGENT_HOSTED_PREVIEW.bundle] : []),
  ]);
  assert.ok(readers.has("3.3.0-beta.1"), "the creative 3.3 sandbox reads 3.3.0-beta.1");
  const manifest = runtimeArtifactManifest(repoRoot);
  for (const version of readers) {
    assert.ok(manifest.schemaVersions.has(version), `runtime closure drops ${version}, which the server reads`);
    assert.equal(manifest.superseded.has(version), false, `${version} must not be dropped`);
    assert.ok(existsSync(join(repoRoot, "dist", "schemas", version, "index.json")), `missing tree ${version}`);
  }
});

test("the sandbox anchors fail closed and a configured preview is kept", () => {
  // tsx caches each module by path, so every variant gets a fresh checkout.
  const variant = (catalog, preview) => {
    const root = fixture();
    const agent = join(root, "server", "src", "training-agent");
    if (catalog) writeFileSync(join(agent, "creative33", "catalog.ts"), catalog);
    if (preview) writeFileSync(join(agent, "candidate-version.ts"), preview);
    return root;
  };
  const roots = [
    variant(),
    variant(undefined, "export const TRAINING_AGENT_HOSTED_PREVIEW = { wireVersion: '3.1-rc.9', bundle: '3.1.0-rc.9' };\n"),
    variant(undefined, "export const SOMETHING_ELSE = 1;\n"),
    variant("export const CREATIVE33_SCHEMA_VERSION = undefined;\n"),
  ];
  try {
    assert.deepEqual([...runtimeSandboxSchemaVersions(roots[0])], ["3.1.0-beta.1"]);
    assert.deepEqual([...runtimeSandboxSchemaVersions(roots[1])].sort(), ["3.1.0-beta.1", "3.1.0-rc.9"]);
    assert.throws(() => runtimeSandboxSchemaVersions(roots[2]), /must export TRAINING_AGENT_HOSTED_PREVIEW/);
    assert.throws(() => runtimeSandboxSchemaVersions(roots[3]), /invalid release version/);
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});

test("a superseded prerelease the creative sandbox reads keeps both of its trees", () => {
  const root = writeSupersessionFixture();
  try {
    writeFileSync(join(root, "server", "src", "training-agent", "creative33", "catalog.ts"),
      "export const CREATIVE33_SCHEMA_VERSION = '3.1.0-beta.2';\n");
    const result = pruneRuntimeArtifacts(root);
    assert.equal(result.manifest.superseded.has("3.1.0-beta.2"), false);
    assert.ok(result.manifest.hosted.has("3.1.0-beta.2"));
    for (const kind of ["schemas", "compliance"]) {
      assert.ok(existsSync(join(root, "dist", kind, "3.1.0-beta.2", "index.json")), kind);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
