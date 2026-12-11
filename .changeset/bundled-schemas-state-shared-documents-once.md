---
"adcontextprotocol": patch
---

Bundled schemas state every document they reference twice or more once, under root `$defs` named by the document's title, and inline the rest. Before, only `core/provenance.json` was stated once, and every other shared document was inlined at each use. Payload validity doesn't change: every bundle accepts what its source document accepts. The bundled tree shrinks from 83.4 MB to 27.0 MB. A root's own `allOf` members stay inline, so the root still states what it composes.
