---
"adcontextprotocol": major
---

4.0 removes three signals and Trusted Match fields that 3.x marked `x-removed-in: "4.0.0"` (#9463):

- `get_signals` top-level `max_results` (#8382). Use `pagination.max_results`.
- The signal definition `onboarder.match_keys` value `name`, on `core/signal-definition.json` and `core/signal-definition-enrichment.json` (#8791). Use `full_name`, added in 3.3. A 4.0 receiver rejects `name`.
- The single-token `tmpx` on the router-to-publisher Identity Match response (#8385). Use `tmpx_providers`.

3.x peers keep sending and reading them. The 4.0 compatibility registry lists the three as removed, and the migration guide's "Removed in 4.0" section names each replacement.
