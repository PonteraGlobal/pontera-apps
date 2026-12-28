# Local walkthrough

Everything below runs on your computer with test data. No real SMS, money, medicine or video call is involved unless you switch a provider on in `.env`.

## Start
```
npm run db:up
npm run db:migrate
npm run dev:seed          # demo staff and two demo pharmacies
npm run dev:api           # terminal 1: http://localhost:3000 (SMS codes print here)
npm run dev:web           # terminal 2: http://localhost:3001
```

## Try the journey (use separate browser windows or private windows, one per person)
1. **Member.** Open the app, enter any Nigerian number (for example 0803 111 2222). The 6-digit text-message code is in `.dev\api.log` (or the API terminal). A first-time member fills a **three-step registration** (about you, where you live and work, how you contribute), then lands on a **home page with one tile per service**. Open **My cover and contributions**, choose how often and how much (for example weekly, 500), press **Pay**, then **Complete test payment**. Then open **Talk to a doctor**, agree to the permissions and describe a problem. The member now sees their **place in the queue** and an estimated wait.
2. **Skip the waiting period (demo only).** `npm run dev:backdate -- 08031112222`. Without this, a brand new member is correctly refused a general-illness consultation for 30 days.
2b. **Triage nurse** (`08010000007`). Sign in (SMS code, then the authenticator code from `npm run dev:totp -- 08010000007`), press **Go on duty**. The **Triage desk** lists the waiting patient: press **Triage**, read the message, choose **Emergency / Urgent / Routine**, pick a doctor who is on duty (or "the first doctor who is free"), add a private note and press **Send to doctor**. Triage as **Emergency** to see that patient jump the queue on the member's screen. The doctor must be **on duty** to be offered.
3. **Physician** (`08010000001`). Sign in the same way. The **My practising licence** card must say "In date" (the demo doctor has a fake verified licence). Press **Go on duty**. Under **Waiting patients** you see only patients the nurse sent you (or anyone); press **Read what they wrote** (the nurse's note shows too), then **Start consultation**. Press **Open video call**, then **Join call**: in test mode a **Test call room** screen opens (no real audio or video). Fill in a medicine and press **Send prescription**. The member has no address yet, so the order waits.
3a. **Member** opens **My medicines and delivery**: "Where should we send your medicine?" Choose state and town (anywhere in Nigeria), type the street, press **Find it on the map**, pick the right place (or use phone location, or the approximate town centre) and **Save this address**. The order goes to the nearest pharmacy. The demo pharmacies are in Lagos, so an address far from Lagos correctly ends up **Finding a pharmacy** until a pharmacy is onboarded nearby.
3b. **Lab (optional).** In the consultation press **Order lab tests**, tick a test, **Send to lab**. Within a few seconds the **Lab orders** section shows it as sent: press **Test lab: normal** (or **critical**) to play the lab. Then **View result** and **Release to patient**. The member sees **My lab results** only after release.
3c. **Medical Director** (`08010000002`) sees **Practising licences** (verify or reject what doctors and nurses submit; yearly renewal flags), who is on duty, and the triage board.
4. **Member** goes back to **Talk to a doctor**: a **Join your video consultation** button appears.
5. **Pharmacy** (`08010000003` Ikeja or `08010000004` Yaba, whichever the order went to). **Verify**, then **Dispense**.
6. **Member** refreshes after a few seconds: the delivery shows **Rider assigned** with a 6-digit handover code. Use the test buttons **Rider picked up** and **Rider delivered**.
7. **Enrolment.** As a member, open **Family and groups** (add a dependant, start or join a group), **My details and privacy** (permissions) and **Become an enrolment agent** (apply). Sign in as the agent supervisor (`08010000008`, authenticator code as above) and approve the application. The applicant then uses **Switch role** to become group administrator (it asks for a 6-digit PIN: choose "I have not set a PIN yet"), invites a phone number, and the invited person sees the invitation under **Family and groups** after signing in. After the supervisor approves, the applicant uses **Switch role** to become an enrolment agent: it asks for the PIN, then **Register this device**, and then shows the sign-up form. The person signed up can then sign in with their phone number (F-87).
8. Other roles: network manager `08010000005` (add or suspend pharmacies), operations `08010000006` (deliveries), medical director `08010000002` (second approvals; choose "Controlled, tier 2" when prescribing to see one), triage nurse `08010000007` (red-flag queue; type "crushing chest pain" as a member to raise one), agent supervisor `08010000008`.

The API terminal also prints the text messages the system would send (new order, medicine ready, delivered, call opened). None contain names, medicines or addresses.

If sign-in says "Too many tries" after repeated testing, run `npm run dev:unlock` (clears the code history; development only).

## Turning on a real provider (one at a time, deliberately)
| Provider | Setting in `.env` | Warning |
|---|---|---|
| Sendchamp SMS | `SMS_PROVIDER=sendchamp`, `SENDCHAMP_API_KEY=...`, `SENDCHAMP_SENDER_ID=...` | Sends real, billable SMS. The key you supplied is a live key. |
| Paystack (test mode) | `PAYMENTS_PROVIDER=paystack` | Needs a public HTTPS URL pointing at `/api/v1/webhooks/payments` (tunnel). |
| Daily.co video | `TELEMEDICINE_PROVIDER=daily`, `DAILY_API_KEY=...` | Creates real (unrecorded) rooms. Optional `DAILY_WEBHOOK_SECRET` once a webhook exists. |
| Mapbox maps | `GEO_PROVIDER=mapbox`, `MAPBOX_PUBLIC_TOKEN=...` | Member screen gains "Find my address on the map"; nearest pharmacy is chosen by road distance. Typed address text and rounded coordinates go to Mapbox (F-82). Off when `GEO_PROVIDER=none`. |

Restart the API after changing `.env`.
