# Pontera

Integrated digital healthcare platform. Baseline documents: `artefacts/revised/` (v2.0). Plan: `docs/00-assessment-and-plan.md`. Status: `docs/tracker.md`.

## Layout
- `apps/api` NestJS modular monolith (PostgreSQL, RBAC, audit, auth)
- `packages/shared` roles, permission matrix (`permission-matrix.v1.json`), auth factor rules
- `infra` local Docker (PostgreSQL 16, Redis 7). Development only.
- `docs` assessment, tracker, findings register, change log, decision register

## Developer setup
Requires Node 22+ and Docker.
```
npm ci
npm run db:up                       # Postgres :55432, Redis :56379 (localhost only)
cp .env.example .env                # then generate the three base64 keys (see comments in the file)
npm run build -w @pontera/shared
MIGRATION_DATABASE_URL=postgres://pontera_owner:dev_owner_password@127.0.0.1:55432/pontera npm run db:migrate
npm test                            # shared + API (API tests use the pontera_test database)
```
First-time note: the init script in `infra/postgres-init` only runs when the Docker volume is created. If you created the volume before pulling it, run `npm run db:down -- -v` once.

## Run the app locally
```
npm run db:up
npm run build -w @pontera/shared
npm run migrate -w @pontera/api                         # uses ../../.env
DEV_SEED_PHONE=08031234567 npm run dev:seed -w @pontera/api   # dev member with a placeholder policy
npm run start:dev -w @pontera/api                       # API on :3000; login codes print in this console
npm run dev -w @pontera/web                             # web on :3001
```
Open http://localhost:3001, sign in with the seeded number, and read the code from the API console (dev only).
Payments (dev): a member with no policy can press "Pay" in the web app; the mock provider completes through the same signed webhook handler and starts cover. `PAYMENTS_PROVIDER=mock` is refused in production; `paystack` needs `PAYSTACK_SECRET_KEY` and is untested against the real service.

Logistics (dev): physicians, pharmacies and network staff are API-only for now (see docs/tracker.md). The member screen shows prescriptions, the delivery handover code, and "test mode rider" buttons that play the courier through the same signed webhook. `COURIER_PROVIDER=mock` is refused in production.

Telemedicine (dev): a physician opens a call on an open consultation (`POST /api/v1/clinical/consultations/:id/session`) and both sides fetch short-lived join links; the vendor is a mock that opens no real call. `TELEMEDICINE_PROVIDER=mock` is refused in production.

Everything still needed from the Company is listed in [docs/inputs-needed.md](docs/inputs-needed.md).

Clinician view: `DEV_SEED_PHONE=08099990001 DEV_SEED_ROLES=triage_nurse npm run dev:seed -w @pontera/api` prints an authenticator
secret once; add it to an authenticator app, sign in with the phone code, then enter the authenticator code.
`.env` is git-ignored; create it from `.env.example` with freshly generated keys.

Background workers (paging and escalation) start with the API; set `WORKERS_ENABLED=false` to turn them off.
`GET /health/ready` shows `paging: not_live` whenever no channel reaches real people: treat that as a launch blocker.

## Rules that are enforced by tests
- Permission matrix: every role x domain x action is checked through the real HTTP guards.
- Audit log is append-only and hash-chained; tampering is detected.
- AI is off by default; the kill switch overrides everything and is Medical Director / admin only.
- No PHI in logs; stub SMS is refused in production.

## Not live yet
SMS/OTP provider, payments, WhatsApp, telemedicine, cover partner, identity verification, Claude. Each needs credentials and an approved decision (see `docs/decision-register.md`).

## Run it locally (development)

1. `npm install`, then start Docker Desktop and run `npm run db:up` and `npm run db:migrate`.
2. `npm run dev:seed` creates one demo staff account per role and two demo pharmacies (secrets in `.dev/staff.json`, git-ignored).
3. In two terminals: `npm run dev:api` (http://localhost:3000, with background workers) and `npm run dev:web` (http://localhost:3001).
4. Sign in with a phone number. The SMS code is printed in the API terminal (no real SMS is sent unless `SMS_PROVIDER=sendchamp`).
5. Staff also need an authenticator code: `npm run dev:totp -- 08010000001` (physician), `08010000002` medical director, `08010000003` / `08010000004` pharmacy (Ikeja / Yaba), `08010000005` network manager, `08010000006` operations, `08010000007` triage nurse.
6. A new phone number signs in as a member: pay with the test button, save a date of birth and address (allow location), describe a problem. The member is past no waiting period only in the demo if you backdate the policy; see docs/local-walkthrough.md.

Real providers are OFF by default: `SMS_PROVIDER=stub`, `PAYMENTS_PROVIDER=mock`, `TELEMEDICINE_PROVIDER=mock`, `COURIER_PROVIDER=mock`. Credentials live in `.env` only.
