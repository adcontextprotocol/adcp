---
"adcontextprotocol": major
---

4.0 requires buyers to use globally unique governance plan IDs (#9077). `sync_plans` said buyers SHOULD use globally unique `plan_id` values, such as UUIDs; it is now a MUST. The governance agent still scopes `plan_id` per owner principal, and a `check_governance` caller that can access more than one plan with the `plan_id` it sends still gets `VALIDATION_ERROR` (#9006). The 4.0 compatibility registry adds the `globally_unique_plan_ids_required_in_4_0` check, which a 3.x run cannot observe.
