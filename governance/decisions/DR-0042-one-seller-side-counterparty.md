---
id: DR-0042
title: A media buy has one seller-side counterparty, and 4.0 adds no storefront or inventory role
class: normative
status: proposed
date: 2026-12-30
refs: ["#9680", "#8993", "#9683", "DR-0001"]
dissent: "None on #9680. On #8993, before #9680 was filed, one commenter supported the two roles: one agent that does everything gets clumsy, and the handoff between narrow agents should be explicit. The author of #9680 also first supported the roles there, and changed position."
---

## Decision

1. **A media buy has one seller-side counterparty: the seller agent the buyer calls.** That agent answers to the buyer for the whole buy, whatever sits behind it.
2. **AdCP 4.0 does not add the three fields from parts A to C of #8993:** the role declaration (`media_buy.sales_role`), the list of inventory agents (`media_buy.inventory_agents`) and the per-package `placement`, which would name the inventory agent and the upstream media buy behind a package. It is not an ad placement.

Here, *counterparty* means the party at the protocol level. It receives the buyer's calls for the buy, holds the state of the buy, reports on it, and answers the buyer when something behind it fails. It does not send the buyer to an upstream party in place of an answer.

The two rulings are separate. #8993 also kept one seller agent that the buyer calls, so the first does not imply the second.

A seller can build its agent from modules: its own code, an internal service, or an AdCP agent that another company runs. A module here is a part of a seller agent, not a schema module (#8359). A buyer learns what the seller agent supports from `get_adcp_capabilities`, not from a role.

**What the first ruling covers, and what it does not:**

- **Resold inventory.** It applies when the parts behind the seller agent act for the same seller, and when they are other companies whose inventory the agent resells. Those cases differ in authorization and in reporting custody. They do not differ in who the buyer's counterparty is.
- **Upstream parties.** It does not say that nothing sits behind a seller agent. Text that names upstream parties stands, including the `upstream_derived` custody value, under which a dispute may have to go to the upstream. The seller agent stays the buyer's contact for that dispute. An intermediary still must not present inferred upstream scope as declared by the upstream agent.
- **Governance.** `approved_sellers` is evaluated against the seller agent the buyer calls. A plan has no field to allow or exclude a party behind that agent, and nothing lets a governance agent check it. The buyer carries that risk today.
- **Agents that only compose proposals.** What counts is who creates the media buy. When the caller of a composition agent executes the buy itself, the caller is the seller-side counterparty for any buyer it sells to, and the composition agent is a module behind it. A seller that declares `media_buy.delegated_composition` and creates the buy itself is covered like any other seller agent. #8651 tracks the open acceptance step of that experimental profile.

## Rationale

**One counterparty.** Holds, acceptance, changes and delivery reporting each need one party that answers to the buyer. The specification already describes this shape. A sales agent can keep one endpoint and execution identity while an internal specialist does the proposal work. A seller that will not apply one part of an accepted proposal must not apply the others. Across companies, `docs/protocol/sync_principal.mdx` says: "No hop sees through the next; each holds its own counterparty accountable". The same sentence leaves seller identity in the data, for reconciliation.

**No role fields in 4.0.** The reasons are independent of the first ruling:

- **The fields describe how a seller is built.** A buyer's questions are about the supply path: which tasks the seller serves, whether it is authorized, and whose numbers a report carries. Capabilities and the publisher's `adagents.json` answer the first two. #9683 proposes the answer to the third for delivery reports.
- **A buyer could not rely on them.** All three are optional, so a seller that most needs to be seen can leave them out.
- **Nothing in them needs a major.** They are optional additions to open schemas, so a later minor can add them. Removing a stable field needs the next major. Shipping them as experimental would lower the cost of removal, but it would not answer whether AdCP wants two agent types.
- **They would tie a seller's published contract to its vendors.** A publisher that moves display to another ad server would change the capabilities document that buyers cache, even when nothing changes for the buyer.
- **The words already have other meanings.** "Storefront" names several different things in the specification today, and #8993 used it both for an agent that acts for the same seller as its inventory agents and for a separate company that resells.

Waiting has a cost. Until #9682 lands, a buyer reads the sales path of a product in each publisher's `adagents.json`. Until #9683 lands, a buyer has no custody statement on delivery rows, only in the experimental report definitions. The governance gap also stays open.

## Implications

**This record settles:**

- who answers to the buyer for a media buy;
- that 4.0 defines no storefront agent type and no inventory agent type. An agent that sells products, executes media buys and reports delivery, and does not answer briefs, is a seller agent with a narrower set of capabilities.

**The three fields are parked, not refused.** A later minor can add one when a proposal:

1. names a decision that a buyer agent, or a governance agent that acts for the buyer, makes differently when it reads the field; and
2. shows that capabilities, `adagents.json` and the report fields cannot support that decision.

One case already meets the first condition: a governance agent would decide differently if it could see that a seller agent books through a vendor the plan leaves out. The optional list of #8993 would not support that decision, because the seller can omit the vendor. A field that every seller must state needs the next major. A minor could, for example, add an optional field and let the governance check treat a missing value as not approved. This record does not block such a proposal.

**This record does not settle:**

- which company contracts with the buyer, invoices it or is paid, and how those companies settle a delivery dispute. Settlement still follows the commercial relationship;
- who the counterparty is when a buyer calls an agent that acts for the buyer and routes to several sellers;
- custody, freshness and roll-up rules for delivery rows (#9683);
- what a module run by another company needs to know about a caller that acts for the same seller (#8910);
- which tasks the smallest 4.0 seller agent must serve (#8757). That it can decline briefs is already decided (#8776).

The record guides later proposals and documentation. It changes no schema, adds no conformance requirement and no graded assertion ([DR-0001]), and leaves every existing seller agent conformant. #9680 tracks the documentation that uses the two role names.

[DR-0001]: ./DR-0001-conformance-assertions-normative-basis.md
