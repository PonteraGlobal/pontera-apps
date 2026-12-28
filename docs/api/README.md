# Pontera API reference

`openapi.json` lists every route (106 at the time of writing): its method, path, the permission it needs, and whether sign-in is required. It is **generated from the code** (`node scripts/gen-openapi.js`), and a test fails if the file is stale or if any route has no access rule. Open it in any OpenAPI viewer (for example Swagger Editor, Redoc or Postman import).

## What it does not describe
- **Request and response bodies.** Each controller validates input in code (zod). Describing them is the next step if a partner needs it; until then read the controller named in each route's `x-source`.
- **Behaviour rules** (limits, waiting periods, consent checks). Those are in `docs/policy-defaults.md` and `docs/findings-register.md`, and most are placeholders.

## Reading a route
| Field | Meaning |
|---|---|
| `x-permission` | The permission-matrix cell the caller's *active role* must hold (`packages/shared/src/permission-matrix.v1.json`). Deny by default. |
| `x-access: any signed-in user` | Needs a session; the service makes its own decision (for example "a physician approving someone else's order"). |
| `x-access: public` | No session. Sign-in steps, health checks, and partner webhooks that are verified by signature instead. |
| `x-source` | The file and line of the route, to read the validation rules. |

## Signing in
`POST /api/v1/auth/otp/request` then `/otp/verify` returns a session token; send it as `Authorization: Bearer <token>`. Staff roles must also pass extra steps (authenticator code, or PIN and registered device) before most routes work: a 403 with `step_up_required` says which. Multi-role users pick a role with `POST /api/v1/auth/role/switch`.

## Partners
Inbound partner webhooks (payments, courier, lab, telemedicine) are the public routes tagged `*Webhook`/`Webhooks`/`Payments`; each checks a signature. Outbound calls to partners go through provider interfaces in the code and are listed in `docs/inputs-needed.md` with what is still missing.
