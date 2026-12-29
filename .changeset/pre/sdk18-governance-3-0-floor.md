---
"adcontextprotocol": patch
---

Training-agent storyboards run on `@adcp/sdk` 18.0.0-beta.0. Since SDK 17.2.0 an agent only advertises request fields that exist in the release it serves, so a 3.0-compat run no longer sends `target_agent` (added in 3.2) on governance intent checks. The reference training agent still requires it, so `governance_spend_authority/denied/check_governance_denied` is a known 3.0-compat failure and that tenant's floor moves from 146 to 145 passing steps. #9524 tracks the training-agent fix that restores it. No schema or wire change.
