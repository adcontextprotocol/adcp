---
"adcontextprotocol": major
---

Lists of property names are open lists that name their target schema, instead of closed copies of that schema's names.

Each list's items are `core/property-name.json`, and each description names the schema that declares the names and states what a receiver does with a name it doesn't recognize:

- Sort keys and page selectors. A seller rejects a name it can't sort by or doesn't page with `INVALID_REQUEST`. `tasks/list` and `list_tasks` `sort.field` names a property of a task (`core/tasks-get-response.json`), through the new `core/task-sort-field.json`. `list_creatives` `sort.field` names a property of a listed creative, or `assignment_count`, which the seller computes and which stays a named value, through the new `core/creative-sort-field.json`. `get_principal` `reporting_subscription_page.list`, and its echo in the response, name an array property of `core/reporting-subscription-state.json`.
- Capability declarations and readbacks. A buyer ignores a name it doesn't recognize. These are `frequency_cap_constraints.mutable_fields` and `frequency_cap_support.mutable_fields` (properties of `core/frequency-cap.json`), `account.requests.changeable_attributes` (properties of `request_account` or of its `brand`), `adcp.principal.supported_sections` (sections of the `sync_principal` `configuration`), the declarations readback's `exclusions[].axis` (properties of `core/principal-declarations.json`), and the SI identity's `consent_scope` (properties of its `user`).

So the capabilities document stays within its structural bounds, `changeable_attributes` holds at most 32 names and `supported_sections` at most 16, each of at most 64 characters, and `frequency_cap_constraints.mutable_fields` carries 4.0 bounds of 16 names of 64 characters. The documented worst case is now 111,004,814 bytes.

The enum files `enums/task-sort-field.json`, `enums/creative-sort-field.json`, `enums/frequency-cap-mutable-field.json` and `enums/reporting-subscription-page-list.json` are removed.

A failed catalog item availability update result and an unreadable availability state are now the closed objects `core/catalog-item-availability-update-failure.json` and `core/catalog-item-availability-state-failure.json`. They replace a `propertyNames` list and a list of forbidden properties, and the wire shape doesn't change. The `sync_catalogs` `REFERENCE_NOT_FOUND` response keeps its `propertyNames` list, because it is a deliberate subset of the envelope (#6594).

A new lint, `scripts/lint-property-name-lists.cjs`, checks that every property-name position names a target schema that exists, and that every `propertyNames` list names only properties the object or its envelope declares.
