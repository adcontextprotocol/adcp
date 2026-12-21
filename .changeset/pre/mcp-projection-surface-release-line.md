---
"adcontextprotocol": patch
---

Schema build: the MCP projection's production and role profiles label their active surface with the release line, never a prerelease checkpoint. During a beta the canonical manifest's `adcp_version` is the prerelease (`4.0.0-beta.0`), and the build used it as the profiles' `surface_version` and in the build log, while the package cap and the projection tests use `4.0.0` for a 4.0 prerelease. Every candidate version is now normalized to `x.y.0` for an `x.y` prerelease before the newest is chosen. Tool selection does not change: no tool is added or deprecated in 4.0.0 yet, so the 4.0.0-beta.0 and 4.0.0 surfaces carry the same 78 production tools. Released schema bundles are unchanged.
