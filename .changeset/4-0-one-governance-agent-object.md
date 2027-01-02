---
"adcontextprotocol": major
---

An account's governance agent is one `governance_agent` object. It replaces the one-item `governance_agents` array (#3432).

An account has had exactly one governance agent since 3.1, so the array could only ever hold one. The object inside keeps its `url` and `authentication`. The new field is used in the `sync_governance` request and response and on the account object that `list_accounts` returns. The `not_carried_over` value on an account request is renamed the same way. Credentials stay write-only. The seller capability `accepted_governance_agents` does not change.

There is no alias: a 4.0 request that carries only `governance_agents` fails validation, and the seller keeps the agent already registered.

**Who must do what:**

- Buyers send `governance_agent` to a 4.0 seller and keep sending `governance_agents` to a 3.x seller. They read responses the same way.
- Sellers read and return `governance_agent` for 4.0 callers. A seller that serves both lines stores one agent and answers each caller in its own shape.
- Governance agents need no change.

Before:

```json
{ "account": { "account_id": "acct_001" }, "governance_agents": [{ "url": "https://governance.example.com", "authentication": { "schemes": ["Bearer"], "credentials": "gov-token-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" } }] }
```

After:

```json
{ "account": { "account_id": "acct_001" }, "governance_agent": { "url": "https://governance.example.com", "authentication": { "schemes": ["Bearer"], "credentials": "gov-token-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" } } }
```
