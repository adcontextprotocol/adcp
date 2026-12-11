---
id: DR-0040
title: In 4.0, commercial terms are open, and signed_fields lists the members terms_digest covers
class: normative
status: proposed
date: 2026-12-11
refs: ["#8756", "#8884", "#8866", "#8501", "#8537", "#8660", "#8090", "DR-0036"]
dissent: none recorded
---

## Decision

**`commercial-terms` and the schemas inside it are open from 4.0.0.** They
follow DR-0036 like every other schema: a new term is an ordinary property,
and a 4.x minor adds it like any other addition. A location inside the terms
stays closed only for one of DR-0036's structural reasons.
`core/canonical-metric-qualifier.json` stays closed as a join key.

**Signed terms say which members are signed.** `commercial_terms.signed_fields`
names the top-level members that `terms_digest` covers, as HTTP Message
Signatures (RFC 9421) list the components a signature covers. The digest is
computed over the object that holds exactly those members and `signed_fields`
itself. Without `signed_fields`, every member is signed, as in 3.3.

**The acceptance rule (#8884) applies to the signed members.** Accepting
signed terms binds the accepting party to every signed member at every depth.
A party that can't interpret a signed member MUST NOT accept the terms. A
member that `signed_fields` doesn't name is not a term: accepting binds no
party to it.

**Features withdrawn to 4.0 because the terms were closed return as ordinary
optional properties:** definition pins, purchase rights, installment selection
in `purchases[]`, and seller-held change terms.

## Rationale

DR-0036 kept `commercial-terms` closed because "an extra key would change
what is signed or what a party is bound by", and left open how the terms grow
in 4.0. Two rules now answer that without closure. The acceptance rule keeps a
party from being bound by a signed member it can't read, wherever that member
sits, including inside the open core schemas the terms already reference. The
signed-fields list keeps an added member that the signer didn't sign from
changing the digest, so opening the terms doesn't break signing.

A declared extension point with must-understand semantics was the expected
direction. It reaches only the members a sender chooses to declare, and the
acceptance rule already covers the rest. The working group chose open terms
with a signed-fields list at the 4.0 kickoff on 2026-12-09: "Open the closed
schemas: commercial terms, ... Signed objects carry a field listing which
fields are signed, as HTTP signatures do, so opening them doesn't break
signing."

## Implications

- DR-0036's open question, how `commercial-terms` grows in 4.0, is settled by
  this record. The signed-payload reason in DR-0036 no longer covers
  `commercial-terms`.
- New terms in 4.x are minor additions. A sender sends a new term only to a
  peer that negotiated the release that defines it (DR-0024).
- Other digest-bound objects are already open, and each states its own
  preimage. This record doesn't change them.
- Not settled here: the precedence of free text over typed members in signed
  terms (#9444).
