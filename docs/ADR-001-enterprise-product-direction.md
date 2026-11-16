# ADR-001: Product direction

**Status:** Accepted — supersedes the earlier distributor-first recommendation
**Date:** 2026-11-16
**Decision owner:** Founder (Vedant Mahajan)

## Context

Five review threads produced two competing product directions:

1. The enterprise readiness review recommended a midmarket distributor
   order-exception workbench (email → reviewable order → ERP reconciliation).
2. `FlowPoint-BUILD_SPEC.md` and `FlowPoint-ROUNDS.md` locked a **Shopify D2C
   India inventory cash scoreboard** as Phase 0 / v1.

An earlier version of this ADR selected the distributor direction on the
basis of "make it an enterprise application." The founder has since directed
that the two Flow Point documents are the active build contract and must be
implemented item by item. That directive settles the question.

## Decision

**Flow Point (Shopify D2C India inventory cash scoreboard) is the active Phase 0
product.** The build contract is `FlowPoint-BUILD_SPEC.md` v1.0.0-r2 together
with the Round 0–2 locks in `FlowPoint-ROUNDS.md`. Work proceeds one item at a
time, each item verified and committed separately.

The distributor order-operations features already in the repository are not to
be destroyed or migrated automatically. They are retained as existing product
surface while the Flow Point product is added. Where the spec describes an
older checkout (Next 15, `859ea1e`, demo schemas), the implementation follows
the spec's **intent** against the current Next 16 multi-tenant codebase and
records any deviation.

## Consequences

- The authority for Phase 0 scope is the build spec, not the earlier README or
  the previous ADR recommendation.
- Known spec corrections from the final enterprise review stay in force:
  no fabricated "recovered cash" metric, honest data-freshness states,
  explicit stock semantics, and a distribution/billing decision that matches
  the chosen app-store route. These are tracked as deviations, not ignored.
- Existing multi-tenant, transactional order and email-review code is
  preserved. New Flow Point models and routes are additive.
- Live Shopify, Stripe, Inngest and PostHog certification requires credentials
  and a real test store; mocked tests are labeled as such and never presented
  as live verification.

## First implemented slice

Enterprise authorization capability matrix in `lib/authorization.ts`,
`requireCapability()` in `lib/auth.ts`, admin-route declaration migration and
`__tests__/capabilities.test.ts`.
