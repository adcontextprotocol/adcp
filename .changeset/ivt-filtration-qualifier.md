---
"adcontextprotocol": minor
---

Add an optional `ivt_filtration` metric qualifier (`unfiltered`, `givt_filtered`, `sivt_filtered`), so a row says which invalid-traffic filtration level its count was taken at. A package may report one `unfiltered` row beside the flat value of the same metric. Closes #7744.
