---
"adcontextprotocol": patch
---

Reliable Reporting (experimental): a seller SHOULD NOT fire `reporting.status_changed` when the only health change is an obligation moving from `waiting` to `healthy` or `complete` because a `snapshot` revision has `row_count` 0 and no earlier revision of the same logical slice was ever committed. Firstness comes from the slice's commit history, not from whether `supersedes_reporting_revision_id` is present, because a predecessor may have aged out of retention. Control totals do not determine emptiness. Every informative health transition still fires, including becoming late or overdue, a failure, recovery, a non-empty first revision, and any later revision that changes health. Polling `get_reporting_status` remains authoritative. This is the `reporting.status_changed` companion to the empty-first-snapshot `reporting.ledger_changed` recommendation in #9354; no field, enum, or capability changes.
