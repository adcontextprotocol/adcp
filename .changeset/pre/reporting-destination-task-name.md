---
"adcontextprotocol": patch
---

Reporting destination references now name the task that issues them. `core/reporting-write-destination.json`, `core/reporting-dataset-share-destination.json` and `sync_accounts` said a `destination_ref` comes from `sync_agent_configuration`, a task no schema defines. They now say `sync_principal` (its `reporting_destinations` section), whose response returns `destination_ref`. `get_reporting_status` says the same. The docs also stop naming a `get_media_buy` task; the task is `get_media_buys`. These are description-only changes.
