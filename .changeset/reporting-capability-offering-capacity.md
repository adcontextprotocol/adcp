---
"adcontextprotocol": patch
---

Raise the experimental Reliable Reporting delivery capability bounds for `offerings` and `reliability_statistics` from 64 to 256 entries. Senders must keep responses within an older peer's 64-entry bound unless that peer explicitly supports the raised bound; a `3.3` wire pin alone does not establish patch-level support.
