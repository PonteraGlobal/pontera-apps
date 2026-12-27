# Pontera: Technical Assessment and Execution Plan

Baseline: Decision Brief v2.0, Implementation Framework v2.0 (IF), System Design and Technical Specification v2.0 (SDS), all in `artefacts/revised/`. Date of assessment: 2026-11-17.

## 1. Current state (Phase 1 assessment)

| Area | Finding |
|---|---|
| Repository | Greenfield. Only `artefacts/` (3 v1.0 + 3 v2.0 .docx). No code, CI, IaC, config, DB or docs. Not a git repository at assessment time. |
| Retain | The three v2.0 documents (source of truth). v1.0 documents are superseded; kept for history only. |
| Modify | Nothing to modify. |
| Develop | Everything: all 12 steps. |
| Dev environment | Node 24.14, npm 11.9, Python 3.14, Git 2.53, Docker 29.2 (Desktop daemon had to be started). No local PostgreSQL; use Docker. Windows 11. |
| External access | No credentials for Paystack, WhatsApp BSP, telemedicine vendor, cover partner, SMS/OTP, ID verification, Claude, cloud account, app-store accounts. All integrations are built behind adapter interfaces and are reported as *structure only* until credentials exist. |

## 2. Reading the baseline: what engineering can and cannot do now

IF Steps 1 to 4 are governance and approvals (decision register, business rules, vendor selection, clinical/privacy/AI approval). They are owned by people, not code. The IF itself says Phase 0 runs **in parallel** with M1 (weeks 1 to 6 / 1 to 4), so Step 5 (foundation) is the first step whose prerequisites are satisfied. Engineering consequences of unresolved decisions:

| Decision | Engineering stance until resolved |
|---|---|
| D-06 hosting | Cloud-agnostic: containers + Postgres + Redis + S3-compatible storage. No cloud-specific IaC committed until chosen. |
| D-03 benefits | Eligibility engine built as versioned, data-driven rules; **no real benefit numbers invented**. Test fixtures are labelled synthetic. |
| D-04 clinical rules | Red-flag engine is a loader for Medical Director-owned rule sets; **no clinical protocol is authored by engineering**. |
| D-13 wallet | `Wallet` is a read-only *contribution balance view* over the ledger (SDS s8 note). |
| D-10 offline conflicts | Implement the SDS-proposed policy (server wins on money/cover; reconciliation queue) behind a policy module so it can change. |
| D-16 Claude route | AI Gateway built with redaction and a provider adapter; **no real patient text sent** until D-16 closes. Executive analytics uses aggregates only, so it is not blocked by identity risk. |
| D-01/D-02/D-09/D-11/D-14 | Adapter interfaces + sandbox stubs flagged `NOT LIVE`; FHIR facade deferred to M4. |

## 3. Architecture (confirmed from SDS s4, no deviation)

Modular monolith: Node.js + NestJS + TypeScript; PostgreSQL (RLS as defence in depth, reporting schema later); Redis + BullMQ; S3-compatible private storage; versioned REST + OpenAPI; Next.js web (ops/provider/exec); React Native + Expo mobile (Android first); shared TypeScript package for roles, permission matrix and validation schemas.

Monorepo (npm workspaces):

```
apps/api        NestJS modular monolith
apps/web        Next.js portals + executive dashboard        (M1 shell, M5 content)
apps/mobile     Expo React Native role-aware app             (M1 shell, M2+ features)
packages/shared roles, permission matrix as code, schemas, types
infra/          docker-compose, migrations tooling
docs/           assessment, tracker, findings, change log, runbooks
```

## 4. Execution plan mapped to the 12 steps

| IF step | Milestone | Engineering action | Status gate |
|---|---|---|---|
| 1 Kickoff, decision register | Phase 0 | Maintain `docs/decision-register.md`; engineering cannot assign owners | Needs humans |
| 2 Business rules | Phase 0 | Build rule-versioning scaffolding only | Blocked on D-03 for real values |
| 3 Vendors | Phase 0 | Adapter interfaces + sandbox stubs; credential inventory in `docs/integrations.md` | Blocked on accounts |
| 4 Clinical/privacy/AI approval | Phase 0 | Technical enablers (consent model, AI tiers); no protocol authoring | Blocked on Medical Director/DPO |
| **5 Platform foundation** | **M1** | **Start now:** repo, CI, Docker env, migrations, PHI-redacting logs, hash-chained audit, auth (OTP/PIN/MFA scaffolding, sessions, device binding), **18-role RBAC + permission matrix as code with automated test**, feature flags/AI kill switch | Permission matrix tests green |
| 6 Membership, contributions, agent mobile | M2 | Members, consent, ledger, idempotent payments, sync API, cover rules | After M1 gate |
| 7 Clinical workflow | M3 | Rules-only intake, roster, booking, telemedicine adapter | After M2; D-04 for protocols |
| 8 Provider fulfilment | M4 | Prescriptions, tokens, labs, logistics | After M3 |
| 9 Claims, ops, exec dashboard | M4/M5 | Claims, settlement, metrics layer, alerts | After M4 |
| 10 AI layer | M6 | AI Gateway, evals, Stage A shadow, Claude over metric tools | After M5; D-15/D-16 |
| 11 Test, pilot, launch | M7 | Pen test, load, a11y, recovery | After M6 |
| 12 Handover | M7/M8 | Docs, runbooks, AI governance pack | Ongoing |

## 5. Session scope (this session)

Step 5 core: the parts that are pure engineering and testable now.
1. Monorepo, tooling, docker-compose (Postgres + Redis), `.env.example`, CI workflow.
2. `packages/shared`: role catalogue (18 roles + AI service identity), permission matrix as versioned code, relationship rules.
3. `apps/api`: config, health, structured logging with PHI redaction, DB layer + SQL migrations, identity/RBAC guards, hash-chained audit with DB-level tamper protection, feature flags + AI kill switch.
4. Automated tests: every matrix cell, separation-of-duties, audit tamper-evidence, RLS/append-only checks against real Postgres.

Not completed this session (and not claimed): authentication providers (need SMS/OTP vendor, so OTP logic built with a stub sender flagged NOT LIVE), web/mobile shells, IaC, CI execution on GitHub.

See `docs/tracker.md` for status and `docs/findings-register.md` for findings (Annex A plus new findings).
