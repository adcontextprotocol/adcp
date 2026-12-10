---
"adcontextprotocol": patch
---

Security docs (#9204): a seller that doesn't advertise request signing (`request_signing.supported` false or absent) ignores signature headers, so it must not answer a signed request with `request_signature_required`, a code that means an unsigned request needed a signature. Buyers sign only for sellers that advertise request signing. The signing guide, the transport error taxonomy and the `request_signature_required` description in `request-signing-error-code.json` now say so. Clarification only: the signature profile, error codes and wire shapes are unchanged. A distinct code for a seller that refuses signed requests is tracked for 4.0.
