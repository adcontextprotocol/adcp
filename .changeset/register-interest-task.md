---
"adcontextprotocol": minor
---

Add the optional, experimental task `register_interest`, so a seller's agent can introduce itself to a buying agent that accepts introductions. A buying agent declares it with `interest.supported: true` in its trust.json onboarding posture. The call is signed under the Web Bot Auth profile, carries no authority and creates no relationship. An agent that declares nothing is unaffected. The descriptions of the `open` and `application` onboarding modes and the orchestrator text in the required-tasks page now allow for it, and the Web Bot Auth profile now says which URL a signature covers and that a receiver refuses a request whose host is not its own. Closes #9330.
