# Decision Register (D-01 to D-17)

Source: SDS v2.0 section 14. Owners and dates must be assigned by the Company; engineering cannot do this. "Engineering stance" is what the code does until the decision is made.

| ID | Decision | Proposed owner | Owner (named) | Target date | Engineering stance |
|---|---|---|---|---|---|
| D-01 | Health cover partner, legal structure, claims format | Leadership, legal | _unassigned_ | _none_ | **Partner: MyCoverGenius (https://mycover.ai/), 2026-11-21, partial.** Adapter targets it; legal structure and claims format still open |
| D-02 | Telemedicine vendor, embed vs vendor UI | Product owner | _unassigned_ | _none_ | **Vendor: MyItura, 2026-11-21. Pontera engages its own doctors (answers F-13).** Embed vs vendor UI, API access and sandbox still open |
| D-03 | Benefits, allocation, waiting/grace, refunds | Finance, carrier | _unassigned_ | _none_ | **Placeholder values received 2026-11-21 (to be replaced after MVP validation).** Built as `placeholder-v0`, refused for production until approved |
| D-04 | Clinical protocols, red flags, outage override | Medical Director | **Dr Rasheed Adeniran** (named 2026-11-21) | _none_ | **Draft principles received (2026-11-21), not yet approved.** Rule-set loader only; no protocol authored by engineering |
| D-05 | Launch network, tariffs, formulary | Operations | _unassigned_ | _none_ | |
| D-06 | Hosting, region, budget | Infrastructure owner | _unassigned_ | _none_ | Cloud-agnostic containers; no IaC yet |
| D-07 | DPO, DPIA, registration, retention | Legal, DPO | _unassigned_ | _none_ | No real personal data processed |
| D-08 | RPO/RTO, SLAs | Engineering, operations | _unassigned_ | _none_ | |
| D-09 | Identity verification | Product, legal | _unassigned_ | _none_ | |
| D-10 | Offline conflict policy | Product, finance | _unassigned_ | _none_ | SDS-proposed policy, behind a policy module |
| D-11 | USSD | Product | _unassigned_ | _none_ | Not built |
| D-12 | Languages for AI intake | Product, Medical Director | _unassigned_ | _none_ | |
| D-13 | Money flow classification | Legal, finance | _unassigned_ | _none_ | Wallet = ledger view only |
| D-14 | Interoperability standards | Engineering, carrier | _unassigned_ | _none_ | FHIR facade deferred |
| D-15 | Regulatory status of AI triage | Legal, Medical Director | _unassigned_ | _none_ | AI flags OFF |
| D-16 | Claude contract and data route | Legal, DPO, engineering | _unassigned_ | _none_ | No real text to any model |
| D-17 | Mobile distribution | Product | _unassigned_ | _none_ | Expo project not yet created |

## Inputs received 2026-11-21 (recorded as provided; none is an approval)

### D-01 Health cover partner: MyCoverGenius
Still needed: written confirmation by counsel of the legal structure (F-03); the claims template or API and data dictionary; sandbox access; an acceptance contact. Engineering has not verified the partner's status or API.

### D-02 Telemedicine vendor: MyItura
Still needed: does MyItura supply doctors or does Pontera engage its own; embedded video or vendor app; API documentation and sandbox; audio/phone fallback; data terms. Engineering has not verified the vendor's status or API.

### D-03 Benefit rules (received text)
1. Waiting periods: certain benefits are subject to a waiting period from policy commencement.
2. Grace periods: a grace period may apply for renewal payments after the due date; cover during it follows policy terms.
3. Refunds: per the insurer's refund policy, with deductions; eligibility and amounts decided by the insurer.

**Why this cannot be built yet:** these are principles without values. The rules engine needs, per plan: which benefits have a waiting period and for how many days; the grace period length and what is covered during it; lapse and reinstatement rules; dependant rules; contribution allocation; refund conditions and deductions; benefit limits. The text also says the *insurer* decides refunds, which suggests refund and eligibility decisions may sit with MyCoverGenius, not Pontera. That affects the design (see D-01) and needs an answer.

### D-04 Clinical rules (received text)
Eight headings: emergency red flags, triage, escalation, referral/transfer, scope of practice, medication safety, documentation/follow-up, infection prevention and safeguarding.

**Why this cannot become the red-flag engine yet:**
- It is a general policy, not a rule set. The engine needs exact trigger criteria (for example which symptom phrasings, which severity qualifiers, in which age groups), the action for each, who is alerted, and the response deadline. "Chest pain" alone cannot be coded without the Medical Director deciding how it is matched.
- The SDS requires the rule set to be **owned and signed off by the named Medical Director**. No name or sign-off has been given, and I will not author or edit clinical rules myself.
- Not covered at all: outage override procedure, locally valid emergency contact numbers (F-22), critical lab-result escalation, urgency band labels, and the intake question bank.

**Safe use now:** these can serve as the headings of the future approved document. A Medical Director should turn them into versioned, signed rules.

## Update 2026-11-21 (second input)

- **D-01:** MyCoverGenius API at https://mycover.ai/. Not yet verified by engineering; API documentation and sandbox still needed.
- **D-02:** MyItura API; **Pontera engages its own doctors.** This means Pontera needs physician onboarding, credential checks, roster and availability in the product (IF Step 7), and MyItura is used for the consultation session. Still open: embedded video vs MyItura's own app, API access, audio fallback.
- **D-03:** Placeholder values supplied for waiting periods (general illness 30 days, pre-existing 180, specific treatments 90, maternity 270, accidents none), grace 30 days, reinstatement within 30 days, dependants, and refund principles. Sponsor states these are placeholders. Implemented as rule set `placeholder-v0` in `packages/shared` (waiting, grace, lapse, reinstatement, dependants; 22 boundary tests). **Not implemented because no values were given:** benefit limits, contribution allocation, refund amounts and deductions (administrative charges, "other permitted deductions" are unspecified).
- **D-04:** unchanged; still needs the Medical Director's signed rule set.

## Placeholders adopted to get the app running (2026-11-21)
Sponsor instruction: use placeholders for every open question; they will be replaced. Each is a setting, not a hard-coded behaviour, and is shown as "placeholder" in the product.

| Open question | Placeholder in use | Where |
|---|---|---|
| D-03 benefit values | `placeholder-v0` (waiting 30/180/90/270/0 days, grace 30, reinstatement 30, dependants 18/25) | `packages/shared/src/plan-rules.placeholder-v0.json` |
| Ambiguities F-37 | until 18th/25th birthday; emergency does not skip waiting; waiting restarts on reinstatement; non-emergency restricted in grace | same file (switches) |
| D-04 red-flag rules | 7 categories from the sponsor text, engineering phrase patterns, 15 minute response deadline, **sign-off: pending** (owner Dr Rasheed Adeniran) | `packages/shared/src/red-flags.placeholder-v0.json` |
| Emergency number (F-22) | literal text `[EMERGENCY_NUMBER_TO_BE_SET]`: **no number is invented** | same file |
| Cover becoming active | dev-only seed script; real cover needs verified payment (not built) | `apps/api/src/db/dev-seed.ts` |
| SMS / one-time codes | dev console prints the code; refused in production | `apps/api/src/auth/sms.ts` |
| Hosting (D-06) | local Docker | `infra/` |
| Benefit limits, refund amounts, contribution allocation | **not built**: no flow uses them yet; will be added with the ledger and claims steps | n/a |

## Sponsor answers for logistics (2026-11-25, CR-006)
| Question | Answer | Where it lives |
|---|---|---|
| Pharmacy model | Partner pharmacies, built so any licensed pharmacy can be onboarded under agreement | `apps/api/src/network/`, migration 006 |
| Pharmacy choice | Nearest eligible pharmacy automatically; patient may pick a preferred one | `packages/shared/src/routing.ts` |
| Courier | An API partner (not yet chosen; needs name, API docs, sandbox key) | not built (next) |
| Controlled drugs | Allowed under stringent rules; rules must be changeable as the law changes | versioned `dispensing_policy_versions`, two approvers (Medical Director and Compliance) |

Full list of what is still needed from the Company, with placeholders and priorities: [inputs-needed.md](inputs-needed.md).
