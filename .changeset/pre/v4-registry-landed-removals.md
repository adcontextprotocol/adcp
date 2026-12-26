---
"adcontextprotocol": patch
---

The 4.0 compatibility registry (`universal/v4-compatibility.yaml`) can now record a removal after it lands. When 4.0 drops a node marked `x-removed-in: "4.0.0"` from the source schemas, its site moves from `schema_sites` to `removed_schema_sites`, or from `sites` to `removed_sites`, instead of leaving the registry. `scripts/lint-v4-compatibility-registry.cjs` checks each removed site against the released bundle named by the new `removal_baseline` field (`4.0.0-beta.0`), and fails when a removed site is still marked in source. The scalar-or-list (#8477) and reserved-word (#8791) groups are split by protocol area, and the migration guide gains a "Removed in 4.0" section. No schema changes.
