---
"adcontextprotocol": major
---

Remove the error-detail and version-negotiation nodes that 3.x marked for 4.0 removal (#9463):

- `adcp.major_versions` on `get_adcp_capabilities`. `adcp.supported_versions` is now required in its place (#3572, #9462).
- `supported_majors` on `VERSION_UNSUPPORTED` details (#3572). Use `supported_versions`.
- The single-string `envelope_field` on `REQUOTE_REQUIRED` details (#8477). Send a one-item array.
- The `RATE_LIMITED` scope `global` (#8791). Use `all`.

The training agent sends `envelope_field` as an array only to callers served 4.x, and keeps sending `major_versions` and `supported_majors`, which 4.0 receivers ignore. The request field `adcp_major_version` stays until the SDKs stop sending it on 4.x requests.
