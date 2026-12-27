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
1. **Member.** Open the app, enter any Nigerian number (for example 0803 111 2222). Copy the 6-digit code from the API terminal. Press **Pay** then **Complete test payment**. Enter a date of birth and an address (allow location), then describe a problem and press **Send**.
2. **Skip the waiting period (demo only).** `npm run dev:backdate -- 08031112222`. Without this, a brand new member is correctly refused a general-illness consultation for 30 days.
3. **Physician** (`08010000001`). Sign in, enter the SMS code, then the authenticator code from `npm run dev:totp -- 08010000001`. Under **Waiting patients** press **Read what they wrote**, then **Start consultation**. Press **Open video call**, fill in a medicine and press **Send prescription**. It shows which pharmacy was chosen (nearest to the member's location).
3b. **Lab (optional).** In the consultation press **Order lab tests**, tick a test, **Send to lab**. Within a few seconds the **Lab orders** section shows it as sent: press **Test lab: normal** (or **critical**) to play the lab. Then **View result** and **Release to patient**. The member sees **Your lab results** only after release.
4. **Member** refreshes: a **Join your video consultation** button and the prescription appear.
5. **Pharmacy** (`08010000003` Ikeja or `08010000004` Yaba, whichever the order went to). **Verify**, then **Dispense**.
6. **Member** refreshes after a few seconds: the delivery shows **Rider assigned** with a 6-digit handover code. Use the test buttons **Rider picked up** and **Rider delivered**.
7. **Enrolment.** As a member, open **People you look after**, **Your permissions**, **Groups** (start one) and **Enrolment agent** (apply). Sign in as the agent supervisor (`08010000008`, authenticator code as above) and approve the application. The applicant then uses **Switch role** to become group administrator (it asks for a 6-digit PIN: choose "I have not set a PIN yet"), invites a phone number, and the invited person sees the invitation under **Groups** after signing in. After the supervisor approves, the applicant uses **Switch role** to become an enrolment agent: it asks for the PIN, then **Register this device**, and then shows the sign-up form. The person signed up can then sign in with their phone number (F-87).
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
