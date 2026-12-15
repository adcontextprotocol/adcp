---
"adcontextprotocol": major
---

Begin AdCP 4.0: a cleanup-first major (RFC #8756). `main` is now the 4.0 line, in beta pre mode, so its next Version Packages cut is `4.0.0-beta.0`. As the November 9 working group session decided, 4.0 removes the second way of doing things that 3.x accumulated (duplicate buying flows, format systems, signal IDs, identity profiles and webhook auth schemes) and reorganizes the schemas, rather than adding features. 3.3 is the last 3.x minor; there is no 3.4. 3.3 stays supported on the `3.3.x` line for at least 12 months after 4.0 GA. Versions & Compatibility now lists 4.0 as pending beta. This changeset makes no wire change by itself. It marks the start of the major, so additive changes that land on `main` resolve to 4.0 betas instead of a 3.4 that will never ship.
