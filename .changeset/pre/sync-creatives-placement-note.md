---
"adcontextprotocol": patch
---

Schema description and docs (#9224): the `creative-assignment.json` note said `sync_creatives` supports no rotation, `placement_refs` or `placement_ids`, which contradicted the `sync_creatives` request schema. It now says what the schema already accepts: the deprecated `assignments[]` shorthand and `assignment_operations` `assign` and `replace` carry `weight` and legacy `placement_ids`; none carry `rotation_mode`, `group_id`, `sequence_position` or `placement_refs`; and `replace` transfers the replaced assignment's rotation settings and placement routing, `placement_refs` included, unless it supplies `placement_ids`. The 3.0 creative migration guide gets the same correction. Description and docs text only: no schema keyword, field or wire behavior changes.
