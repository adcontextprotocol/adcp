---
id: DR-XXXX
title: Identify broadcast material by platform and report quality per creative revision
class: normative
status: proposed
date: 2026-12-21
refs: ["#8652", "#8011", "PR #8019", "DR-0033"]
dissent: none
---

## Decision

Under experimental `creative.broadcast_delivery`, a canonical product lists
`accepted_delivery_platforms` as BrandRefs. `delivery_platform_required`
defaults to false. A mandatory requirement always travels with its list.

A buyer identifies an uploaded spot with one `delivery_platform` entry in
`industry_identifiers` on a revisioned `video_hosted` sync. Its `platform_brand`
selects the issuing BrandRef and its `value` identifies the material.
The seller resolves the file before checking the required video slot.

The seller reports `delivery_platform_qc` on the current `list_creatives`
row, scoped to the account, creative and buyer revision. It is a read-only
observation. A replacement starts pending and cannot inherit an earlier
result. Approval and technical acceptance remain separate.

## Rationale

Two platforms can issue the same material ID. One qualified identifier
keeps those IDs distinct without adding an enum member per vendor. A
traffic identifier can still accompany the material reference.

A sync task can finish before the platform checks the file. A buyer needs
to recover the result even after disconnecting. Reading it alongside the
current revision avoids a new task and keeps mutable seller observations
out of the buyer's immutable creative content.

## Implications

This proposal targets peers negotiating the 4.0 feature and creative
revisions. Older peers can use direct delivery when allowed. A seller
must withhold a mandatory offer from a peer that cannot honor it, or
reject assignment if support cannot be established. Never translate a
required reference into an ordinary upload.

The working group still needs to confirm the identifier, readback surface
and failure vocabulary. Platform authentication, transfer, result transport
and checks specific to an individual broadcaster remain outside this draft.
