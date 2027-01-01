# Inputs needed from the Company

Everything below is something engineering cannot decide or obtain. Each item has a **placeholder in use** so the app keeps working, and says **what it blocks**. Tick items off as you supply them; send the item and I replace the placeholder, run the tests, and update the register.

Priority: **P1** = blocks a real pilot or any real money, medicines or patients. **P2** = blocks a feature going live. **P3** = improves quality; the placeholder is acceptable for a while.

Last updated 2026-12-21. Related: [decision-register.md](decision-register.md), [findings-register.md](findings-register.md).

---

## Received so far (stored in your git-ignored `.env`, never in the repo)

| Item | Status |
|---|---|
| Sendchamp key (a **live** key) | Adapter built and tested against a mock only. Left OFF (`SMS_PROVIDER=stub`) so nothing sends real SMS. Needs a registered sender ID. |
| Paystack `sk_test_` secret | Stored. App still uses the mock until you set `PAYMENTS_PROVIDER=paystack` and expose a public webhook URL (tunnel). |
| Daily.co key (stand-in for MyItura) | Adapter built, tested against a mock. Switch on with `TELEMEDICINE_PROVIDER=daily`. Webhook not yet created in Daily. |
| MyCoverGenius test keys | Stored. Not integrated: need Authentication, Environments, Fund Wallet, Testing, Go Live and API reference pages. |
| Sendbox app id, secret, tokens, docs (Basics only) | Stored. Not integrated: need the Create Shipment and Tracking pages, auth header format, and answers on webhooks and proof of delivery. |
| Mapbox public token | Stored in `.env`. Used when `GEO_PROVIDER=mapbox` (road distances and address search). Privacy wording needed, see F-82. |
| GitHub repo `PonteraGlobal/pontera-apps` | Not pushed (waiting for your go-ahead). |

**Rotate the secrets that were pasted into chat** before real data flows.

## A. Credentials and accounts (things I cannot create)

| # | Item | Priority | What to send | Placeholder in use | Blocks |
|---|---|---|---|---|---|
| A1 | **SMS / OTP provider** (e.g. Termii, Sendchamp, Twilio) | P1 | Provider name, API key, approved sender ID | Dev console prints codes (`paging: not_live`) | Real sign-in codes, paging nurses, every notification (F-47) |
| A2 | **Paystack account, test keys** | P1 | Test secret key, public key, a public HTTPS webhook URL | Mock provider, signed like Paystack | Real payments (F-51) |
| A3 | **Courier API partner** | P1 | Partner name, API docs, sandbox key, webhook signing method | `MockCourier` | Real deliveries (F-66) |
| A4 | **Maps / geocoding provider** | P2 | Provider (Google Maps, Mapbox, OSM-based) and key | Straight-line distance, coordinates supplied by the app | Road distance, address lookup, delivery cost (F-61) |
| A5 | **MyCoverGenius** (health cover partner) | P1 | API docs, sandbox key, claims format, an acceptance contact | None (not integrated) | Cover issuance and claims (D-01, F-36) |
| A6 | **Telemedicine vendor**: MyItura (as named in the brief) or another video/voice provider | P2 | Vendor name; API docs; sandbox key; how a session is created and a join link made; webhook signing method and event names; whether the vendor records calls; pricing | `MockTelemedicine`: opens a session, issues 5-minute per-person links, takes signed started/ended events. Test links point at a `.invalid` host and the member screen says "test mode" | Real consultations (D-02, F-65) |
| A7a | **Lab partner (API)** | P2 | Partner name, API docs, sandbox key, webhook signing, what patient identifiers they need on a sample | `MockLab` | Real lab orders and results (F-80) |
| A7 | **WhatsApp Business provider** | P3 | Provider, approved templates | None | WhatsApp notifications |
| A8 | **Push notifications (Firebase)** and **Apple / Google developer accounts** | P2 | Project, accounts | None (no mobile app yet) | Mobile app release (D-17) |
| A9 | **Company-owned GitHub organisation / repo** | P2 | Repo created, access for me to push | Local only | CI has never run (F-33) |
| A10 | **Cloud / hosting account** | P2 | Provider, region, budget | Local Docker | Any hosted environment, KMS keys, backups (D-06, F-32) |
| A11 | **Claude / AI data route** (only if AI features are wanted) | P3 | Contract, data-handling route | AI flags OFF | AI intake and insights (D-15, D-16) |
| A12 | **ID verification provider** (NIN / BVN / similar) | P2 | Provider and legal basis | None | Identity checks (D-09) |
| A13 | **A Company email domain** | P3 | Domain for receipts and system mail | Synthetic `@payments.pontera.invalid` sent to Paystack | Email receipts (F-56) |

## B. Clinical decisions (Medical Director, Dr Rasheed Adeniran, with a pharmacist)

| # | Item | Priority | What to send | Placeholder in use | Blocks |
|---|---|---|---|---|---|
| B1 | **Signed red-flag rules** | P1 | The rule set, approved and signed | `placeholder-v0`, 7 categories, 15-minute deadline | Any real triage (F-35, D-04) |
| B2 | **National emergency number** and emergency guidance text | P1 | The number and the wording | Literal text `[EMERGENCY_NUMBER_TO_BE_SET]` | Safe guidance to members (F-22) |
| B3 | **Clinical protocols** (triage, escalation, referral, scope of practice, medication safety, documentation, infection prevention, safeguarding) | P1 | Signed protocols | Headings only | Clinical go-live (D-04) |
| B4 | **Duty roster and on-call rules** | P1 | Who is on duty when; escalation timings | Everyone holding the nurse role is paged; 15-minute repeat, cap 12 are my assumptions | Paging the right person (F-44, F-49) |
| B5 | **Formulary: which drugs belong to which class** | P1 | Drug list mapped to classes | Physician types a class by hand | Safe prescribing (F-59, F-67) |
| B6 | **Controlled-drug policy** under current Nigerian law | P1 | Approved classes, limits, conditions (days supply, refills, age, delivery, ID, second approval) | `placeholder-v0`: `controlled_tier_1/2` with strict defaults | Any controlled prescription in production (F-59) |
| B7 | **Prescriber rules** | P1 | Who may prescribe (MDCN registration check), who may issue each class | Physician role only; no licence check | Prescribing (F-68) |
| B8 | **Lab test catalogue and result rules** | P2 | Tests, critical-value rules, who is told, whether results are released by the physician first | 5 placeholder tests; physician releases; critical alerts the physician (IC-22) | Real lab orders and results (F-80) |
| B9 | **Clinical wording for member-facing messages** | P3 | Approved text | Cautious engineering text | Member communications |

## C. Money and insurance (Finance, the insurer, counsel)

| # | Item | Priority | What to send | Placeholder in use | Blocks |
|---|---|---|---|---|---|
| C1 | **Contribution prices and plan structure** | P1 | Approved plans, amounts, periods | NGN 1,000 per 30 days, labelled "placeholder" | Any real charge (F-52) |
| C2 | **Benefit rules**: waiting, grace, reinstatement, dependants, limits, refunds | P1 | Approved by finance and the insurer | `placeholder-v0` (30/180/90/270/0 days, grace 30, reinstatement 30) | Cover decisions (D-03, F-34, F-37) |
| C3 | **Answers to four ambiguities in those rules** | P1 | See F-37: age cut-off, emergency vs waiting period, waiting restart on reinstatement, restricted care in grace | Engineering guesses, listed in F-37 | Correct eligibility |
| C4 | **What happens to money received after the grace period** | P1 | Approve reinstatement with insurer reference, or refund | Money is recorded and held for review; no action exists | Late payers (F-54) |
| C5 | **Money-flow classification** (is Pontera holding funds?) and counsel's opinion | P1 | Legal opinion | Wallet is a read-only ledger view | Regulatory status (D-13, F-09) |
| C6 | **Accounting design**: chart of accounts, settlement to partners, refunds, daily reconciliation | P2 | Finance specification | Single-entry contribution ledger | Settlement and refunds (F-53) |
| C7 | **Pharmacy and courier commercial terms** | P2 | Fees, who pays delivery, settlement timing | Not modelled | Logistics billing |

## D. Legal, privacy and compliance (counsel, Data Protection Officer)

| # | Item | Priority | What to send | Placeholder in use | Blocks |
|---|---|---|---|---|---|
| D1 | **Data Protection Officer**, DPIA, NDPC registration, retention periods | P1 | Names, documents, schedule | No real personal data processed | Handling real patients (D-07) |
| D2 | **Legal structure and licensing** for operating a health platform and cover | P1 | Counsel's confirmation | None | Launch (D-01, F-03) |
| D3 | **Pharmacy agreement terms** | P2 | The agreement text and version | Version label `pharmacy-terms-placeholder-v0` | Onboarding pharmacies (F-60) |
| D4 | **Regulatory position of AI triage** | P3 | Opinion | AI flags OFF | AI features (D-15) |
| D5 | **Consent wording and purposes** | P2 | Approved consent texts for each purpose, in English and local languages | Placeholder wording `placeholder-v0`, 7 purposes | Enforcing consent (F-85) |
| D6 | **Dependant, group and agent rules** | P2 | How many dependants, who counts as one, their cover, group size and who may run a group, agent onboarding checks, cash handling | 4 dependants, 3 groups, 200 per group, any member may start a group, supervisor approves agents | Enrolment at launch (F-84, F-86, F-87) |

## E. Operations and network

| # | Item | Priority | What to send | Placeholder in use | Blocks |
|---|---|---|---|---|---|
| E1 | **Launch pharmacies** (names, licence numbers, addresses, hours) | P2 | List and licence evidence | Test data only | A real pharmacy network (D-05) |
| E2 | **Routing radius and rules** | P3 | Maximum distance, after-hours rules | 25 km placeholder | Routing quality (F-61) |
| E3 | **Delivery service levels** | P3 | Time targets, retry rules, returns of controlled drugs | Failed delivery just flags operations | Delivery operations (F-73) |
| E4 | **Support and escalation staffing** | P2 | Who handles support, held payments, failed deliveries | Roles exist; no screens | Day-to-day operations |
| E5 | **Offline conflict policy**, USSD, local languages | P3 | Decisions | SDS-proposed policy; USSD not built | Agent and low-connectivity flows (D-10, D-11, D-12) |

## F. Engineering approvals (small, but they are yours to give)

| # | Item | Priority | What to send | Placeholder in use |
|---|---|---|---|---|
| F1 | **Approve the 4 derived permission rows** (group admin, agent supervisor, network manager, operations manager) | P2 | "Approved" or edits | Derived by engineering (F-23) |
| F2 | **Approve matrix additions**: `ledger:create:own` for members (F-57), policy-change approval (F-64), consultation and second approval cells (IC-13) | P2 | "Approved" or edits | Service-level checks instead |
| F3 | **Approve my assumed security values**: PIN rules, idle timeouts (10 / 30 min), break-glass 72 h review, OTP limits | P2 | "Approved" or edits | Listed in F-24, F-26 |
| F4 | **Assign owners and dates for D-01 to D-17** | P1 | Names and dates | `_unassigned_` |
| F5 | **Hardware security keys for system administrators** | P2 | Decide key model | System admin sign-in fails closed (F-25) |

---

## Added after the owner's review
- **Real contribution rate**: price of one day of cover, the smallest payment, and whether to offer reminders or automatic payments (needs a card-on-file or direct-debit choice with Paystack) (F-96).
- **Trade groups**: the full names of NURTW, ACOMORAN, RTEAN, ASNAT, TRAAN, NATA, NUTMEN, AMWMF, NANTS, MAWA, NUTGTWN, and whether union membership needs its own consent (F-97).
- **Triage rules** from the Medical Director: what makes a patient an emergency or urgent, how many doctors must be on duty, and real minutes per consultation (F-98).
- **Doctor and nurse onboarding**: who may add staff, which licences are accepted (MDCN, NMCN), how the licence number is checked against the issuing body, indemnity cover, and whether pharmacists get the same screen (F-100).
- **A better address source** for towns and villages the map does not know, if the owner wants one (F-101).
- **Video**: switch the test call room to the real Daily service (`TELEMEDICINE_PROVIDER=daily`) once recording and consent rules are decided (F-102).

## What I can do without any of the above
Mobile app shell, enrolment (agents, groups, dependants), consent module, pharmacy and physician web screens, lab-order workflow against a mock lab, notification templates, an expiry sweep, a pharmacy licence-lapse job, and API documentation. Say which you want next.

## Added with the reminders and planned shifts
- Wording and timing of the cover-due text (currently: the day before cover ends, then once per period for up to 30 days) and of the address chase (once after 24 hours).
- Who may set a duty rota for others (today each clinician plans their own shifts).
- Whether members should be charged automatically (needs a Paystack card-on-file decision and card-saving consent).

## Added 1 Jan 2027
- **Your own phone number** (for `SMS_REAL_ALLOWLIST`) so real texts can be tried safely. Until then nothing real is sent.
- A **Sendchamp sender name** approved for "Pontera" (texts currently go out under the default sender).
- The **Sendbox** documents: the page shared was Sandbox (sandbox.co.in, an Indian verification-API company) and the MyCoverGenius page was a product list; neither has what is needed to build the courier or insurer integrations.

- **Security-key recovery:** what happens if an administrator loses every key (who may reset it, and how it is approved). Please also try the sign-in once with a physical security key.

- **Sendbox handover proof (decision):** Sendbox cannot return our handover code, ID check or signature, so deliveries booked through it cannot complete under the current safety rules. Choose one: (a) the pharmacy or operations staff confirms the code the patient reads out, in our app; (b) ask Sendbox whether it has a delivery-code or signature feature we can use; (c) accept Sendbox's "delivered" alone for non-controlled medicines. I have built none of these.
- **Sendbox staging:** its staging address presents the wrong security certificate. Ask Sendbox support, or confirm the correct staging address from the developer dashboard. Also needed: a public address where Sendbox can reach this API (`PUBLIC_API_URL`), a random `COURIER_WEBHOOK_TOKEN`, and Pontera's operations phone number for riders.
- **MyCoverGenius:** the pages shared cover setup, keys, testing and errors only. The product and purchase pages (for the health products, their request and response details, and the webhook events) are still needed to build it.
