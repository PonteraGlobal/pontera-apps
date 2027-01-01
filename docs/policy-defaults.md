# Policy defaults taken from similar services (placeholders, not sign-off)

The owner asked for these to be set by looking at comparable businesses. They are starting points, easy to change (one constant each), and each needs its named owner to confirm before real patients are served. Nothing here is legal, clinical or regulatory advice.

## Delivery rules (owner to confirm: Medical Director + Operations)
| Rule | Default | Basis |
|---|---|---|
| Delivery attempts | Up to 3 failures, then pick-up at the pharmacy (already built) | Online pharmacies usually allow redelivery, often with a charge or a limited hold |
| Waiting for pick-up | 15 days, then the pharmacy treats it as returned | Comparable services hold 15 to 30 days |
| Medicine that comes back | Never restocked or resold. The pharmacy quarantines it, then returns it to the supplier or destroys it, and writes it down | UK/Canadian pharmacy policies; Nigerian guidance on returned stock (verify against the NAFDAC text) |
| Controlled drugs | Never retried or converted automatically. Always a manual case for the Medical Director and pharmacist, recorded | Controlled Medicines Regulations 2019 cover the whole chain including disposal (text still to be read) |
| Refrigerated medicines | Not offered for delivery in the MVP | Comparable services dispose of them after short delays |

Built: the 3-failure limit, no automatic handling of controlled drugs, the 15-day hold for pick-up orders, and the pharmacy record of medicine set apart then returned or destroyed (F-93). Not built: witness rules for controlled-drug destruction.

## Duty roster (owner: Medical Director)
- Shifts: self-declared on the day, up to 12 hours (was 24). Planning shifts in advance is not built; the pilot is small enough to do it by phone. Build it when there are more than about 10 clinicians.
- Minimum cover: 2 people per role (triage nurse, physician), matching the VA suggestion of at least two licensed providers. The Medical Director sees a warning at 1 and a red alert at 0. Alerts still go to everyone with the role when nobody is on duty.
- Who sets it: each clinician for themselves; the Medical Director watches.

## Consent wording and withdrawal (owner: DPO + counsel)
- Age: under 18 is a child, so a parent or guardian consents; the platform must check the guardian, not just a ticked box (NDPA 2023 s.31, per KPMG/PwC summaries).
- Withdrawing: allowed any time, never changes what was lawfully done before. After withdrawal no new health requests are accepted and no non-essential messages are sent.
- Care already under way (open consultation, prescription, delivery): finishes, because stopping midway can harm the patient; the records are kept for the legal retention period. This reading of the law needs counsel to confirm.
- The wording text itself stays `placeholder-v0` until counsel writes it.

## Dependants, groups and agents (owner: Product + Compliance)
| Rule | Default | Basis |
|---|---|---|
| Dependants per member | 5 (spouse + up to 4 children under 18) | NHIA family cover |
| Adult age | 18 | Child's Rights Act, referenced by the NDPA |
| Groups per administrator / members per group | 3 / 200 (unchanged) | No benchmark found; keep until pilot data |
| Agent batch / hourly limit | 50 / 200 (unchanged) | No benchmark found |
| Agent approval | A supervisor approves each new agent (built) | Comparable group-enrolment schemes use a responsible party to initiate enrolment |

## System administrator sign-in (MVP)
`SYSADMIN_AUTH=totp_mvp` in the environment accepts phone code + authenticator code in place of the hardware key. Limit it to one or two named people. Replace with security-key sign-in before wider launch (F-91).

## Added after the owner's review (all placeholders; owners named in the findings register)
| Area | Default | Basis |
|---|---|---|
| Contribution | Any amount from N100 to N50,000, daily, weekly or monthly; cover bought at the plan's daily rate | Pay-as-you-go micro-health schemes let members pay small amounts as often as they can; the real rate is the company's decision (F-96) |
| Queue order | Emergency, then urgent, then longest wait; untriaged red flags count as emergencies; requests expire after 48 hours | Standard emergency-triage practice; the 48 hours is a guess (F-98) |
| Wait estimate | 10 minutes per consultation per doctor on duty | A guess; replace with measured times (F-98) |
| Doctor and nurse licences | Verified by the Medical Director; at most about a year; warning 30 days before expiry; required for duty, consultations, prescribing and triage | Annual practising licence renewal for Nigerian doctors (MDCN) and nurses (NMCN); no register lookup (F-100) |
| Delivery address | Asked only after a prescription exists | Owner's instruction (F-99) |

## Set from similar businesses on the owner's instruction (1 Jan 2027: "find similar and familiar businesses and use their rules")
These are benchmark defaults, not approved rules. The business will correct them. Sources are public models, named so the owner can judge the fit.

| Area | Default used | Modelled on |
|---|---|---|
| Contribution | Member chooses amount and rhythm (daily, weekly, monthly); cover is bought in proportion at the plan's daily rate; a reminder goes out the day before cover ends; a grace period keeps emergency care available after a missed payment | Pay-as-you-go micro-health cover such as Hygeia/Leadway micro plans, and Kenya's M-TIBA wallet |
| Waiting periods | Emergency care at once; other care after the waiting days already set in the rules file | NHIA Basic Health Care Provision Fund, HMO practice |
| Dependants (decision recorded, NOT built) | One family cover: the member plus a spouse and up to 4 children under 18 are covered by the member's contribution; the member (guardian) asks for care on a dependant's behalf; an adult dependant must agree for themselves; each dependant's consultations appear in the member's history under the dependant's name | NHIA / NHIS family rule (principal, spouse, up to 4 children under 18) |
| Triage priority | Emergency, urgent, routine, in that order, with the nurse able to raise a case; emergencies jump the queue | Manchester Triage System categories (simplified to three) |
| Controlled drugs | Only a doctor with a verified licence, only from a pharmacy with a controlled authorisation, a second approval before routing, handover to the patient in person with ID | Pharmacists Council of Nigeria / NAFDAC controlled-drug rules as generally described |
| Consent wording | Separate, plain-language consents for care, SMS contact, sharing with the pharmacy and courier, and lab results; each can be withdrawn at any time | NDPA 2023 consent principles and common telehealth apps |
| Doctor licence | MDCN licence renewed each calendar year (1 Jan to 31 Dec); certificate uploaded; Medical Director verifies | MDCN annual practising licence |
