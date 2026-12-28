# Implementation Tracker

Statuses: Not Started, In Progress, Blocked, Under Review, Completed. Last updated 2026-11-17.
"Completed" means the acceptance tests listed for that row ran and passed. Nothing below is Completed unless it says so with evidence.

## Step-level

| Step | Milestone | Status | Notes / blockers |
|---|---|---|---|
| 1 Kickoff, decision register | Phase 0 | Blocked (people) | Owners/dates for D-01..D-17 need humans. See `decision-register.md`. |
| 2 Lock business rules | Phase 0 | Blocked | D-03, D-13, D-01. Engineering will not invent values. |
| 3 Confirm vendors | Phase 0 | Blocked | No accounts/credentials. Adapter structure only. |
| 4 Clinical/privacy/AI approval | Phase 0 | Blocked | Medical Director, DPO, counsel (D-04, D-07, D-15, D-16). |
| **5 Platform foundation** | M1 | **In Progress** (core done, see below) | Remaining: native phone app (agent offline capture now works as an installable web app, F-94), design system, IaC (D-06), Redis/BullMQ wiring, OpenAPI, hardware-key MFA, CI first run |
| 6 to 12 | M2 to M7 | Not Started | Depend on Step 5 gate |

## Step 5 modules

| Module | Requirement | Depends on | Status | Files | Tests (result) | Outstanding |
|---|---|---|---|---|---|---|
| Monorepo, CI, local infra | IF Step 5, SDS 4 | none | Under Review | `package.json`, `infra/`, `.github/workflows/ci.yml` | Build OK locally; CI workflow **not yet run on GitHub** | Push to Company-owned GitHub |
| Role catalogue (18 + AI identity) | SDS 6.1, F-05 | none | Completed | `packages/shared/src/roles.ts` | 5 tests pass | Sub-case F-24 |
| Permission matrix as code | SDS 6.3, IF s6 "Role-based access" | roles | Completed (matrix v1.0.0) | `permission-matrix.v1.json`, `permissions.ts` | 569 shared tests pass; **plus E2E**: 19 roles x 13 domains x 6 actions through the HTTP guards | 4 derived roles need approval (F-23) |
| Config + secrets validation | SDS 12.1 | none | Completed | `config/env.ts` | 3 tests pass | KMS (D-06) |
| PHI-redacting logging | IF Step 5 | none | Completed | `common/redact.ts`, `logger.ts` | 9 tests pass (found + fixed 2 leaks) | Sentry scrubbing (later) |
| Field encryption | SDS 8 | config | Completed (dev key source) | `common/crypto.ts` | 3 tests pass (rotation, AAD, tamper) | Move keys to KMS |
| DB, migrations, least-privilege role | SDS 4 | none | Completed | `db/`, `migrations/001_foundation.sql`, `infra/postgres-init` | Checksum + rollback tests pass | Reporting schema, read replica (M5) |
| Hash-chained append-only audit | SDS 12.1, F-06 | DB | Completed | `audit/`, migration 001 | Chain, 200-way concurrency, UPDATE/DELETE/TRUNCATE denied for app and owner, superuser tamper detected | External anchoring / WORM export |
| RLS defence in depth | SDS 4 | DB | In Progress | `devices` policy | Cross-user read/write denied | Apply to every PHI table as created |
| Auth: OTP, PIN, TOTP, sessions, device binding, revocation | SDS 12.1, IF acceptance "Authentication and access" | audit, crypto | In Progress | `auth/` | 25+ tests: throttle, replay, lockout, idle/absolute expiry, remote revoke, device revoke | **SMS provider NOT LIVE**; WebAuthn hardware key; per-IP/Redis rate limit; SIM-swap controls; account recovery; lost-phone flow UI |
| RBAC guards (deny by default, step-up, active-role only) | SDS 6.2 | auth, matrix | Completed for foundation | `rbac/rbac.ts` | Matrix E2E + guard behaviour tests pass | Relationship checks arrive with each domain module |
| Break-glass | SDS 6.2 | audit | Completed (service) | `breakglass/` | Reason, DPO outbox, self-review blocked | Outbox relay worker, review SLA (assumed 72 h) |
| Feature flags + AI kill switch | SDS 11.3, IF Step 10 | audit | Completed (backend) | `flags/`, `admin/` | Off by default, kill switch wins, MD-only | UI toggle, drill procedure |
| Eligibility rules engine (placeholder-v0) | SDS 5, IF Step 6 | roles pkg | In Progress | `packages/shared/src/eligibility.ts`, `plan-rules.placeholder-v0.json` | 22 boundary tests pass (waiting, grace, lapse, reinstatement, dependants) | Persistence of decisions, benefit limits, refunds (no values given), insurer approval of real rules; refused in production while status is placeholder |
| Red-flag screen + rules-only intake (placeholder-v0) | SDS 11.3, IF Step 7 | RBAC, audit | In Progress | `packages/shared/src/red-flags*`, `apps/api/src/clinical/`, migration 002 | 31 shared tests + 5 API tests (no PHI in DB/audit/outbox, no reassurance, RLS) | Clinician queue UI, acknowledgement flow, outbox relay/alerting, Medical Director sign-off |
| Member cover endpoint | SDS 5, 9 | eligibility | In Progress | `apps/api/src/members/` | 5 API tests (status from DB rows, RLS, grace/lapse) | Verified-payment path (Paystack not live) |
| Web app (member sign-in, cover, intake) | SDS 3.1 | API | In Progress | `apps/web/` | Real headless-browser run: sign-in, cover, red flag, benign, reload, sign-out, no console errors | Cookie hardening (F-40), other roles' screens, a11y audit, low-bandwidth test |
| Clinician red-flag queue (API + web) | SDS 11.3, 11.5, IF Step 7 | intake, RBAC, auth | In Progress | `apps/api/src/clinical/queue.controller.ts`, migration 003, `apps/web` | 13 API tests incl. database-level role checks; real-browser run: member raises flag, nurse MFA, opens, acknowledges | **Paging/escalation worker (F-45, blocks pilot)**, roster/assignment (F-44), patient context (F-46) |
| Paging: outbox relay, escalation, notification records | SDS 4, 5, 11.5; F-45 | queue, audit | In Progress | `apps/api/src/workers/`, `notify/`, migration 004 | 21 API tests (retry/backoff, dead-letter, concurrent relays, fallback, no-PHI text, escalation cadence, cap, unreachable-retry); live dev run: nurse paged in ~1 s | **No live channel (F-47, blocks pilot)**, digest (F-48), roster (F-49) |
| MFA provisioning | SDS 12.1, F-43 | auth | In Progress | `auth.service.ts` (`provisionTotp`), dev seed | Self-enrol refused, provisioned secret accepted, rotation needs MFA | Admin provisioning tool/UI, WebAuthn for system admin |
| Contributions, ledger, verified-payment cover start | SDS 5, 8; IF Step 6; D-13 | auth, rules engine, audit | In Progress | `apps/api/src/payments/`, migration 005, web PayCard | 31 API tests: signature (missing/wrong/tampered), replay, 20-way concurrent delivery, concurrent payments by one member, underpay/wrong currency, unknown reference, failed-then-success, provider-must-confirm, grace renewal, lapsed => held, no PII to provider, DB denies direct policy/ledger writes, append-only ledger even for owner; real-browser run: new member pays, cover becomes active | **Paystack not live (F-51)**, price is placeholder (F-52), finance review actions (F-54), refunds/reconciliation (F-53), notifications (F-58) |
| Enrolment (agents, groups, dependants), consent, sync API | SDS 5; IF Step 6 | members | In Progress | `apps/api/src/enrolment/`, migration 013, `apps/web/app/enrol.tsx` | Consent history append-only, dependants encrypted and private, agent apply/approve/suspend and self-approval refused, batch capture (accepted/duplicate/conflict/rejected, nothing created for bad records, retry-safe), member signs in to the agent-made account, group invite/accept/decline/leave/remove, masked roster, privacy between groups, caps; browser journey passes | Consent enforced for care and SMS only (F-85); dependants have no cover (F-84); no offline/device/cash (F-87); wording and limits are placeholders |
| Duty roster (F-44) | SDS 11.5 | paging | Done (placeholder model) | `apps/api/src/duty/`, migration 016, `duty.integration.spec.ts` | Fail-safe paging, expiry, privacy, roles | F-90 |
| Finance held-payments screen; failed-delivery recovery | IF Step 8, CR-006 | payments, logistics | Done (display only / placeholder limits) | `staff.tsx` FinanceConsole, migration 015, `delivery-recovery.integration.spec.ts` | Retry limit, conversion to pick-up, controlled refused, permissions, audit | F-54, F-89 |
| **Logistics (CR-006) remainder**: lab orders, pharmacy/physician screens, notifications | New (CR-006) | pharmacy network | Not Started | | | Needs partner, courier, maps, controlled-drug and prescriber decisions |
| Pharmacy network, routing, versioned dispensing policy (CR-006 part 1) | Sponsor 2026-11-25 | RBAC, audit | In Progress | `packages/shared/src/{routing,dispensing-policy}.ts`, `apps/api/src/network/`, migration 006 | 27 shared tests + 25 API tests: onboarding both orders, DB activation guard, RLS (members see only active pharmacies, never agreements), nearest/preferred/fallback, controlled authorisation routing, two-approver policy change, no self-approval, immutability, placeholder refused in production | Controlled-drug rules are placeholder (F-59), maps provider built, off by default (F-61, F-82), no pharmacy staff login (F-63) |
| Consultation, e-prescription, pharmacy fulfilment, courier delivery (CR-006 part 2) | Sponsor 2026-11-23/25 | network, policy, rules engine, outbox | In Progress | `apps/api/src/logistics/`, migration 007 | 25 API tests: cover check via rules engine, policy refusal (fail closed, audited), nearest/preferred routing, controlled routing, tier-2 second approval, pharmacy sees only own orders, no patient identity/medicine to courier, outbox retry, signed courier webhook, handover code (wrong/locked), proof required for controlled, failed delivery, append-only events, RLS | Courier is a mock (F-66), no formulary (F-67), no prescriber licence check (F-68), no screens except member (F-69), no notifications (F-71) |
| Telemedicine session seam (CR-006 part 3) | Sponsor 2026-11-23 (D-02) | consultations | In Progress | `apps/api/src/telemedicine/`, migration 008, member "Your consultation" card | 7 API tests: open (idempotent, vendor sees only opaque id + mode), outage retry, role/owner refusal, short-lived per-party links never stored, completed consultations refused, signed webhook (bad signature, duplicate, late event, unknown session) | Vendor not chosen: mock only (F-65). No in-app media, chat or recording; physician screen not built (F-69) |
| Expiry sweep (prescriptions, pharmacy licence/agreement lapse) | F-62, F-72 | network, prescriptions | In Progress | `apps/api/src/workers/expiry.worker.ts`, migration 009 | 3 API tests: expiry, dispensed untouched, idempotent, licence and agreement suspension, routing exclusion, stranded count | No notifications yet (F-71); stranded orders are not rerouted |
| Notifications, provider adapters (Sendchamp, Daily), staff screens, waiting list, dev seed (CR-006 part 4) | Sponsor 2026-12-21 | outbox, consultations, network | In Progress | `apps/api/src/notify/`, `auth/sendchamp.ts`, `telemedicine/telemedicine.ts` (DailyTelemedicine), `clinical/waiting.controller.ts`, `apps/web/app/staff.tsx`, `scripts/dev-*.js`, migrations 010-011 | API 250 tests (notifications 4, adapters 6 on mocked HTTP, waiting list 3) plus a browser journey: member, physician, pharmacy | Sendbox and MyCoverGenius not integrated (docs incomplete); Paystack not run against the real service (needs tunnel); Sendchamp is a live key, left off |
| Lab orders and results (CR-006 part 5) | Sponsor 2026-11-23 | consultations, outbox | In Progress | `apps/api/src/labs/`, migration 012, physician and member lab screens | 8 API tests: order, validation, retry, signed result, duplicate/overwrite refused, encryption, release gating, audit, notifications, dev mock lab; browser journey | Mock lab only; no patient identity sent; placeholder catalogue (F-80) |
| Mobile shell / design system | IF M1 | matrix pkg | Not Started | | | Next |
| IaC, environments | IF M1 | D-06 | Blocked | | | Hosting decision |

## Test evidence (this session, local, 2026-11-24)
- `packages/shared`: 622 passed. `apps/api`: 227 passed (10 suites) against real PostgreSQL 16 in Docker. `npm run build`: OK.
- Not run: GitHub CI, load/perf, security scan, pen test, accessibility, any clinical/AI evaluation (not yet applicable).

## Next actions (in order)
1. Humans: assign D-01, D-02, D-03, D-04, D-13, D-16 owners (they block the most work).
2. Choose an SMS/OTP provider and give credentials (F-47), the one remaining blocker for paging to reach real phones.
3. Approve permission matrix rows marked `derived` (F-23) and the PIN/idle-timeout/break-glass assumptions (F-24, F-26).
3. Engineering: Next.js shell + Expo shell consuming `@pontera/shared`; BullMQ worker + outbox relay; OpenAPI; then Step 6 (members, consent, ledger, idempotent payments, sync API).
