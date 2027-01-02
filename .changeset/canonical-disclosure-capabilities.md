---
"adcontextprotocol": minor
---

Add optional `disclosure_capabilities` to the canonical format shared params (`formats/canonical/_base.json`), in the same shape the deprecated `core/format.json` field already uses: which disclosure positions a format renders, each with its supported persistence modes (#9289). Lets `build_creative` check a brief's `compliance.required_disclosures` against a canonical format before build, instead of only failing with `COMPLIANCE_UNSATISFIED` after. A `footer` capability requires a `disclaimer` (or `legal_text`) slot in the format's `slots`. Optional and additive; the legacy `Format` object and its flat `supported_disclosure_positions` are unchanged.
