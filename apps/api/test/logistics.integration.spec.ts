import request from 'supertest';
import { Harness, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { COURIER } from '../src/common/tokens';
import { MockCourier } from '../src/logistics/courier';
import { OutboxWorker } from '../src/workers/outbox.worker';
import { ReminderWorker } from '../src/workers/reminder.worker';
import { lagosToday } from '../src/members/members.controller';
import { addDays } from '@pontera/shared';

let h: Harness;
let courier: MockCourier;
beforeAll(async () => { h = await bootApp(); courier = h.app.get(COURIER) as MockCourier; });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());
const today = () => lagosToday();

type Who = { id: string; phone: string; auth: Record<string, string> };
async function as(roles: string[], factors = ['otp', 'mfa'], orgId?: string, licensed = true): Promise<Who> {
  const u = await seedUser(h, roles, orgId, true, licensed);
  const s = await h.app.get(SessionService).create(u.id, factors, null);
  const auth = { Authorization: `Bearer ${s.token}` };
  if (roles.length === 1 && roles[0] !== 'member') await http().post('/api/v1/auth/role/switch').set(auth).send({ role: roles[0] });
  return { ...u, auth };
}
let n = 0;
async function activePharmacy(nm: Who, lat: number, opts: { controlled?: boolean; lon?: number } = {}) {
  const r = await http().post('/api/v1/network/pharmacies').set(nm.auth).send({
    name: `Logistics Pharmacy ${++n}`, licenceNo: `LG-${Date.now()}-${n}`, licenceExpiresOn: addDays(today(), 365),
    addressText: '5 Pharmacy Road', state: 'Lagos', lat, lon: opts.lon ?? 3.35,
  }).expect(201);
  const id = r.body.id as string;
  await http().post(`/api/v1/network/pharmacies/${id}/verify-credentials`).set(nm.auth).expect(200);
  await http().post(`/api/v1/network/pharmacies/${id}/agreement`).set(nm.auth)
    .send({ termsVersion: 't', signedByName: 'P. Pharmacist', signedOn: today(), validUntil: addDays(today(), 365), evidenceRef: 'DOC' }).expect(200);
  if (opts.controlled) await http().post(`/api/v1/network/pharmacies/${id}/controlled-authorisation`).set(nm.auth).send({ reference: 'A-1', validUntil: addDays(today(), 100) }).expect(200);
  const staff = await as(['pharmacy'], ['otp', 'mfa'], id);
  return { id, staff };
}
/** A covered member (past the waiting periods) with a date of birth and delivery address at the given latitude. */
async function member(lat: number, opts: { dob?: string | null; address?: boolean } = {}) {
  const m = await as(['member'], ['otp']);
  await h.owner.query(`INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'placeholder-v0',$2,$3)`, [m.id, addDays(today(), -400), addDays(today(), 200)]);
  const profile: Record<string, unknown> = {};
  if (opts.dob !== null) profile.dateOfBirth = opts.dob ?? '1990-05-05';
  if (opts.address !== false) profile.address = { addressText: '9 Patient Close, Ikeja', lat, lon: 3.35 };
  if (Object.keys(profile).length) await http().put('/api/v1/members/me/profile').set(m.auth).send(profile).expect(200);
  return m;
}
async function intake(m: Who, text = 'mild headache for two days') {
  return (await http().post('/api/v1/intakes').set(m.auth).send({ complaint: text }).expect(201)).body.id as string;
}
async function consult(phys: Who, intakeId: string) {
  return (await http().post('/api/v1/clinical/consultations').set(phys.auth).send({ intakeId }).expect(201)).body.id as string;
}
const rxBody = (over: Record<string, unknown> = {}) => ({
  items: [{ name: 'Paracetamol', dose: '500mg', instructions: 'two tablets, twice daily' }], drugClass: 'non_controlled', daysSupply: 5, refills: 0, delivery: true, ...over,
});
const issue = (phys: Who, consultationId: string, over: Record<string, unknown> = {}) =>
  http().post(`/api/v1/clinical/consultations/${consultationId}/prescriptions`).set(phys.auth).send(rxBody(over));
const rxStatus = async (id: string) => (await h.owner.query('SELECT status FROM prescriptions WHERE id=$1', [id])).rows[0].status as string;
const pump = async () => h.app.get(OutboxWorker).runOnce();
const hook = (obj: unknown, sig?: string) => {
  const body = Buffer.from(JSON.stringify(obj));
  return http().post('/api/v1/webhooks/courier').set('Content-Type', 'application/json').set('x-courier-signature', sig ?? courier.sign(body)).send(body.toString());
};
let ev = 0;
const courierEv = (reference: string, status: string, proof?: Record<string, unknown>) => ({ id: `e${Date.now()}-${++ev}`, reference, status, proof });

/** Full happy path up to a delivery that a courier has been assigned. */
async function toAssigned(lat: number, over: Record<string, unknown> = {}, ph?: { controlled?: boolean }) {
  const nm = await as(['network_manager']);
  const pharm = await activePharmacy(nm, lat + 0.01, ph);
  const m = await member(lat);
  const phys = await as(['physician']);
  const con = await consult(phys, await intake(m));
  const rx = (await issue(phys, con, over).expect(201)).body;
  await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/verify`).set(pharm.staff.auth).expect(200);
  const d = (await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/dispense`).set(pharm.staff.auth).expect(200)).body;
  await pump();
  const del = (await h.owner.query('SELECT courier_ref, status FROM deliveries WHERE id=$1', [d.deliveryId])).rows[0];
  const code = ((await http().get('/api/v1/members/me/prescriptions').set(m.auth).expect(200)).body as { deliveryInfo: { handoverCode: string } | null }[])[0].deliveryInfo?.handoverCode;
  return { nm, pharm, m, phys, con, rx, deliveryId: d.deliveryId as string, ref: del.courier_ref as string, code: code as string, status: del.status as string };
}

describe('member profile', () => {
  it('stores date of birth and address, address encrypted at rest, and validates input', async () => {
    const m = await as(['member'], ['otp']);
    await http().put('/api/v1/members/me/profile').set(m.auth).send({ dateOfBirth: '1985-02-03', address: { addressText: '12 Secret Lane, Yaba', lat: 6.5, lon: 3.37 } }).expect(200);
    const got = (await http().get('/api/v1/members/me/profile').set(m.auth).expect(200)).body;
    expect(got).toMatchObject({ dateOfBirth: '1985-02-03', address: { addressText: '12 Secret Lane, Yaba', lat: 6.5, lon: 3.37 }, registered: false });
    const raw = (await h.owner.query('SELECT address_enc FROM member_profiles WHERE user_id=$1', [m.id])).rows[0].address_enc as Buffer;
    expect(raw.toString('utf8')).not.toContain('Secret Lane');
    for (const bad of [{ dateOfBirth: '2999-01-01' }, { dateOfBirth: '1800-01-01' }, { dateOfBirth: 'x' }, { address: { addressText: 'ab', lat: 6, lon: 3 } }, { address: { addressText: '12 Secret Lane', lat: 99, lon: 3 } }])
      await http().put('/api/v1/members/me/profile').set(m.auth).send(bad).expect(400);
    const nurse = await as(['triage_nurse']);
    await http().put('/api/v1/members/me/profile').set(nurse.auth).send({ dateOfBirth: '1985-02-03' }).expect(403);
  });
});

describe('consultation', () => {
  it('a physician starts one for a covered member; duplicates, uncovered members and other roles are refused', async () => {
    const m = await member(31.0); const phys = await as(['physician']);
    const iid = await intake(m);
    const c = await http().post('/api/v1/clinical/consultations').set(phys.auth).send({ intakeId: iid }).expect(201);
    expect(c.body.channel).toBe('not_live_placeholder');
    await http().post('/api/v1/clinical/consultations').set((await as(['physician'])).auth).send({ intakeId: iid }).expect(409);
    const nurse = await as(['triage_nurse']);
    await http().post('/api/v1/clinical/consultations').set(nurse.auth).send({ intakeId: iid }).expect(403);
    await http().post('/api/v1/clinical/consultations').set(m.auth).send({ intakeId: iid }).expect(403);
    await http().post('/api/v1/clinical/consultations').set(phys.auth).send({ intakeId: 'nope' }).expect(400);
    await http().post('/api/v1/clinical/consultations').set(phys.auth).send({ intakeId: '00000000-0000-4000-8000-000000000000' }).expect(404);
    await http().post(`/api/v1/clinical/consultations/${c.body.id}/complete`).set(phys.auth).expect(200);
    await http().post(`/api/v1/clinical/consultations/${c.body.id}/complete`).set(phys.auth).expect(404);
  });

  it('respects cover through the rules engine: no policy, and a new policy still inside its waiting period', async () => {
    const phys = await as(['physician']);
    const none = await as(['member'], ['otp']);
    const r1 = await http().post('/api/v1/clinical/consultations').set(phys.auth).send({ intakeId: await intake(none) }).expect(409);
    expect(r1.body.reason).toBe('POLICY_NOT_STARTED');
    const fresh = await as(['member'], ['otp']);
    await h.owner.query(`INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'placeholder-v0',$2,$3)`, [fresh.id, today(), addDays(today(), 30)]);
    const r2 = await http().post('/api/v1/clinical/consultations').set(phys.auth).send({ intakeId: await intake(fresh) }).expect(409);
    expect(r2.body.reason).toBe('WAITING_PERIOD');
    expect(r2.body.availableFrom).toBe(addDays(today(), 30));
  });
});

describe('issuing a prescription', () => {
  it('checks the policy, routes to the nearest pharmacy, encrypts the medicines, audits it, and the member can see it', async () => {
    const nm = await as(['network_manager']);
    const near = await activePharmacy(nm, 32.01), far = await activePharmacy(nm, 32.2);
    const m = await member(32.0); const phys = await as(['physician']);
    const con = await consult(phys, await intake(m));
    const r = await issue(phys, con).expect(201);
    expect(r.body).toMatchObject({ status: 'routed', controlled: false, policyVersion: 'placeholder-v0', policyStatus: 'placeholder' });
    const row = (await h.owner.query('SELECT pharmacy_id, items_enc, delivery_enc, policy_version, requirements FROM prescriptions WHERE id=$1', [r.body.id])).rows[0];
    expect(row.pharmacy_id).toBe(near.id);
    expect(row.pharmacy_id).not.toBe(far.id);
    expect((row.items_enc as Buffer).toString('utf8')).not.toContain('Paracetamol');
    expect((row.delivery_enc as Buffer).toString('utf8')).not.toContain('Patient Close');
    expect(row.requirements).toMatchObject({ pharmacistVerification: true, signatureRequired: true });
    expect((await h.owner.query(`SELECT retention_class FROM audit_events WHERE action='prescription.issued' AND resource_id=$1`, [r.body.id])).rows).toEqual([{ retention_class: 'clinical_access' }]);
    expect(JSON.stringify((await h.owner.query(`SELECT metadata FROM audit_events WHERE resource_id=$1`, [r.body.id])).rows)).not.toMatch(/Paracetamol|Patient Close/);
    const mine = (await http().get('/api/v1/members/me/prescriptions').set(m.auth).expect(200)).body;
    expect(mine[0]).toMatchObject({ status: 'routed', items: [{ name: 'Paracetamol' }], pharmacy: { name: expect.stringMatching(/Logistics Pharmacy/) } });
    expect((await http().get('/api/v1/clinical/prescriptions').set(phys.auth).expect(200)).body[0]).toMatchObject({ id: r.body.id, status: 'routed' });
  });

  it('honours the patient\'s preferred pharmacy over a nearer one', async () => {
    const nm = await as(['network_manager']);
    const near = await activePharmacy(nm, 33.01), mine = await activePharmacy(nm, 33.1);
    const m = await member(33.0);
    await http().put('/api/v1/members/me/preferred-pharmacy').set(m.auth).send({ pharmacyId: mine.id }).expect(200);
    const phys = await as(['physician']);
    const r = await issue(phys, await consult(phys, await intake(m))).expect(201);
    expect((await h.owner.query('SELECT pharmacy_id, route_reason FROM prescriptions WHERE id=$1', [r.body.id])).rows[0]).toEqual({ pharmacy_id: mine.id, route_reason: 'patient_preference' });
    expect(near.id).not.toBe(mine.id);
  });

  it('is refused, with reasons, when the dispensing policy says no (fail closed)', async () => {
    const nm = await as(['network_manager']); await activePharmacy(nm, 34.01, { controlled: true });
    const m = await member(34.0), minor = await member(34.0, { dob: addDays(today(), -365 * 10) }), noDob = await member(34.0, { dob: null });
    const phys = await as(['physician']);
    const c1 = await consult(phys, await intake(m)), c2 = await consult(phys, await intake(minor)), c3 = await consult(phys, await intake(noDob));
    const tooLong = await issue(phys, c1, { drugClass: 'controlled_tier_1', daysSupply: 30 }).expect(422);
    expect(tooLong.body.reasons).toContain('DAYS_SUPPLY_EXCEEDS_LIMIT');
    expect((await issue(phys, c1, { drugClass: 'controlled_tier_1', refills: 2 }).expect(422)).body.reasons).toContain('REFILLS_NOT_PERMITTED');
    expect((await issue(phys, c1, { drugClass: 'mystery' }).expect(422)).body.reasons).toEqual(['UNKNOWN_DRUG_CLASS']);
    expect((await issue(phys, c2, { drugClass: 'controlled_tier_1', daysSupply: 7 }).expect(422)).body.reasons).toContain('PATIENT_BELOW_MINIMUM_AGE');
    expect((await issue(phys, c3, { drugClass: 'controlled_tier_1', daysSupply: 7 }).expect(422)).body.reasons).toContain('PATIENT_BELOW_MINIMUM_AGE');   // unknown age fails closed
    expect((await h.owner.query(`SELECT count(*) n FROM prescriptions WHERE consultation_id IN ($1,$2,$3)`, [c1, c2, c3])).rows[0].n).toBe('0');
    expect((await h.owner.query(`SELECT 1 FROM audit_events WHERE action='prescription.refused' AND outcome='denied' AND actor_user_id=$1`, [phys.id])).rowCount).toBeGreaterThan(0);
  });

  it('validates input and relationship: no address, bad body, someone else\'s consultation, no consultation', async () => {
    const m = await member(35.0, { address: false }); const phys = await as(['physician']), other = await as(['physician']);
    const con = await consult(phys, await intake(m));
    for (const bad of [{ items: [] }, { drugClass: 'Bad Class!' }, { daysSupply: 0 }, { daysSupply: 1.5 }, { refills: -1 }, { delivery: 'yes' }])
      await issue(phys, con, bad).expect(400);
    await issue(other, con).expect(404);                                                // not their consultation
    await http().post(`/api/v1/clinical/consultations/${con}/complete`).set(phys.auth).expect(200);
    await issue(phys, con).expect(404);                                                 // consultation closed
    const nurse = await as(['triage_nurse']);
    await issue(nurse, con).expect(403);
  });

  it('a prescription written before the patient has an address waits, then goes to the nearest pharmacy the moment they add one', async () => {
    const nm = await as(['network_manager']);
    const pharm = await activePharmacy(nm, 35.51);
    const m = await member(35.5, { address: false }); const phys = await as(['physician']);
    const con = await consult(phys, await intake(m));
    const rx = (await issue(phys, con).expect(201)).body;
    expect(rx.status).toBe('awaiting_address');
    expect(await rxStatus(rx.id)).toBe('awaiting_address');
    // the pharmacy sees nothing yet
    expect((await h.owner.query(`SELECT count(*)::int n FROM prescriptions WHERE id=$1 AND pharmacy_id IS NOT NULL`, [rx.id])).rows[0].n).toBe(0);
    // a day later with still no address: one reminder text is queued, and only one
    const queuedChase = async () => (await h.owner.query(`SELECT 1 FROM outbox_events WHERE payload->>'template'='rx_address_chase' AND payload->'audience'->>'id'=$1`, [rx.id])).rowCount;
    await h.app.get(ReminderWorker).runOnce();
    expect(await queuedChase()).toBe(0);                                                  // too soon
    await h.owner.query(`UPDATE prescriptions SET issued_at = now() - interval '25 hours' WHERE id=$1`, [rx.id]);
    await h.app.get(ReminderWorker).runOnce(); await h.app.get(ReminderWorker).runOnce();
    expect(await queuedChase()).toBe(1);
    // the patient adds an address: it is routed in the same step
    const done = (await http().put('/api/v1/members/me/profile').set(m.auth).send({ address: { addressText: '9 Patient Close, Ikeja', lat: 35.5, lon: 3.35 } }).expect(200)).body;
    expect(done.prescriptionsRouted).toBe(1);
    expect(await rxStatus(rx.id)).toBe('routed');
    expect((await h.owner.query('SELECT pharmacy_id FROM prescriptions WHERE id=$1', [rx.id])).rows[0].pharmacy_id).toBe(pharm.id);
    // a doctor with no verified licence cannot prescribe
    const unlicensed = await as(['physician'], ['otp', 'mfa'], undefined, false);
    await http().post('/api/v1/clinical/consultations').set(unlicensed.auth).send({ intakeId: await intake(await member(35.6)) }).expect(403);
  });

  it('a controlled drug goes only to a pharmacy with a current controlled authorisation; none available => unrouted until one is authorised', async () => {
    const nm = await as(['network_manager']);
    const plain = await activePharmacy(nm, 36.001);
    const m = await member(36.0); const phys = await as(['physician']);
    const con = await consult(phys, await intake(m));
    const r = await issue(phys, con, { drugClass: 'controlled_tier_1', daysSupply: 7 }).expect(201);
    expect(r.body).toMatchObject({ status: 'unrouted', controlled: true });
    expect(r.body.requirements).toMatchObject({ pharmacyAuthorisationRequired: true, idCheckAtHandover: true, recipientMustBePatient: true });
    const authorised = await activePharmacy(nm, 36.1, { controlled: true });
    const again = await http().post(`/api/v1/clinical/prescriptions/${r.body.id}/reroute`).set(phys.auth).expect(200);
    expect(again.body.status).toBe('routed');
    expect((await h.owner.query('SELECT pharmacy_id FROM prescriptions WHERE id=$1', [r.body.id])).rows[0].pharmacy_id).toBe(authorised.id);
    expect(plain.id).not.toBe(authorised.id);
    await http().post(`/api/v1/clinical/prescriptions/${r.body.id}/reroute`).set(phys.auth).expect(404);   // only unrouted orders
  });

  it('tier 2 needs a second approval from the Medical Director (never the prescriber) and cannot be delivered', async () => {
    const nm = await as(['network_manager']); const auth = await activePharmacy(nm, 37.01, { controlled: true });
    const m = await member(37.0); const phys = await as(['physician']);
    const con = await consult(phys, await intake(m));
    await issue(phys, con, { drugClass: 'controlled_tier_2', daysSupply: 3, delivery: true }).expect(422);       // delivery not permitted
    const r = await issue(phys, con, { drugClass: 'controlled_tier_2', daysSupply: 3, delivery: false }).expect(201);
    expect(r.body.status).toBe('awaiting_second_approval');
    await http().post(`/api/v1/pharmacy/prescriptions/${r.body.id}/verify`).set(auth.staff.auth).expect(404);   // not routed, pharmacy cannot see it
    await http().post(`/api/v1/clinical/prescriptions/${r.body.id}/second-approve`).set(phys.auth).expect(403);
    const weak = await as(['medical_director'], ['otp']);
    await http().post(`/api/v1/clinical/prescriptions/${r.body.id}/second-approve`).set(weak.auth).expect(403);
    const md = await as(['medical_director']);
    const ok = await http().post(`/api/v1/clinical/prescriptions/${r.body.id}/second-approve`).set(md.auth).expect(200);
    expect(ok.body.status).toBe('routed');
    expect((await h.owner.query('SELECT second_approved_by FROM prescriptions WHERE id=$1', [r.body.id])).rows[0].second_approved_by).toBe(md.id);
    await http().post(`/api/v1/clinical/prescriptions/${r.body.id}/second-approve`).set(md.auth).expect(404);   // once only
    // the database itself refuses the prescriber as second approver
    await expect(h.owner.query('UPDATE prescriptions SET second_approved_by = physician_user_id WHERE id=$1', [r.body.id])).rejects.toThrow();
  });

  it('can be cancelled before verification, not after', async () => {
    const nm = await as(['network_manager']); const ph = await activePharmacy(nm, 38.01);
    const m = await member(38.0); const phys = await as(['physician']);
    const a = (await issue(phys, await consult(phys, await intake(m))).expect(201)).body.id;
    await http().post(`/api/v1/clinical/prescriptions/${a}/cancel`).set(phys.auth).expect(200);
    expect(await rxStatus(a)).toBe('cancelled');
    await http().post(`/api/v1/pharmacy/prescriptions/${a}/verify`).set(ph.staff.auth).expect(409);
    const m2 = await member(38.0); const con2 = await consult(phys, await intake(m2));
    const b = (await issue(phys, con2).expect(201)).body.id;
    await http().post(`/api/v1/pharmacy/prescriptions/${b}/verify`).set(ph.staff.auth).expect(200);
    await http().post(`/api/v1/clinical/prescriptions/${b}/cancel`).set(phys.auth).expect(409);
  });
});

describe('pharmacy fulfilment', () => {
  it('shows a pharmacy only its own orders, without the patient\'s identity or address', async () => {
    const nm = await as(['network_manager']);
    const a = await activePharmacy(nm, 40.01), b = await activePharmacy(nm, 41.01);
    const m = await member(40.0); const phys = await as(['physician']);
    const rx = (await issue(phys, await consult(phys, await intake(m))).expect(201)).body;
    const qa = (await http().get('/api/v1/pharmacy/prescriptions').set(a.staff.auth).expect(200)).body;
    expect(qa.map((x: { id: string }) => x.id)).toContain(rx.id);
    expect(JSON.stringify(qa)).not.toContain(m.phone);
    expect(JSON.stringify(qa)).not.toMatch(/Patient Close|member_user_id|dropoff|delivery_enc/);
    expect(qa.find((x: { id: string }) => x.id === rx.id)).toMatchObject({ items: [{ name: 'Paracetamol' }], requirements: { signatureRequired: true } });
    expect((await http().get('/api/v1/pharmacy/prescriptions').set(b.staff.auth).expect(200)).body.map((x: { id: string }) => x.id)).not.toContain(rx.id);
    await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/verify`).set(b.staff.auth).expect(404);
    // direct database access is limited too
    const seen = await h.db.tx((c) => c.query('SELECT id FROM prescriptions'), { userId: b.staff.id });
    expect(seen.rows.map((r) => r.id)).not.toContain(rx.id);
    // not a pharmacy account, or not linked to any pharmacy
    const unlinked = await as(['pharmacy']);
    await http().get('/api/v1/pharmacy/prescriptions').set(unlinked.auth).expect(403);
    await http().get('/api/v1/pharmacy/prescriptions').set(m.auth).expect(403);
    await http().get('/api/v1/pharmacy/prescriptions').set((await as(['pharmacy'], ['otp'], a.id)).auth).expect(403);   // phone code alone is not enough
  });

  it('must verify before dispensing; dispensing for delivery queues a courier job through the outbox', async () => {
    const nm = await as(['network_manager']); const ph = await activePharmacy(nm, 42.01);
    const m = await member(42.0); const phys = await as(['physician']);
    const rx = (await issue(phys, await consult(phys, await intake(m))).expect(201)).body;
    await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/dispense`).set(ph.staff.auth).expect(409);
    await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/verify`).set(ph.staff.auth).expect(200);
    await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/verify`).set(ph.staff.auth).expect(409);
    const d = (await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/dispense`).set(ph.staff.auth).expect(200)).body;
    expect(d).toMatchObject({ status: 'dispensed', collection: false });
    expect((await h.owner.query('SELECT status FROM deliveries WHERE id=$1', [d.deliveryId])).rows[0].status).toBe('pending_courier');
    const before = courier.jobs.length;
    await pump();
    expect(courier.jobs.length).toBe(before + 1);
    const job = JSON.stringify(courier.jobs[courier.jobs.length - 1]);
    expect(job).toContain('Patient Close');                              // the rider needs the address
    expect(job).not.toMatch(/Paracetamol|two tablets|paracetamol/i);      // never the medicine
    expect(job).not.toContain(m.phone);                                   // never the patient's phone or identity
    expect((await h.owner.query('SELECT status, courier_provider FROM deliveries WHERE id=$1', [d.deliveryId])).rows[0]).toEqual({ status: 'courier_assigned', courier_provider: 'mock-courier' });
    const mine = (await http().get('/api/v1/members/me/prescriptions').set(m.auth).expect(200)).body[0];
    expect(mine.deliveryInfo).toMatchObject({ status: 'courier_assigned', handoverCode: expect.stringMatching(/^\d{6}$/) });
    expect((await h.owner.query('SELECT code_enc FROM deliveries WHERE id=$1', [d.deliveryId])).rows[0].code_enc.toString('utf8')).not.toContain(mine.deliveryInfo.handoverCode);
    await pump();                                                         // a second pass does not create a second job
    expect(courier.jobs.length).toBe(before + 1);
  });

  it('retries the courier job with backoff when the courier is down, then assigns it', async () => {
    const nm = await as(['network_manager']); const ph = await activePharmacy(nm, 43.01);
    const m = await member(43.0); const phys = await as(['physician']);
    const rx = (await issue(phys, await consult(phys, await intake(m))).expect(201)).body;
    await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/verify`).set(ph.staff.auth).expect(200);
    const d = (await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/dispense`).set(ph.staff.auth).expect(200)).body;
    courier.failNext = true;
    expect((await pump()).failed).toBeGreaterThanOrEqual(1);
    expect((await h.owner.query('SELECT status FROM deliveries WHERE id=$1', [d.deliveryId])).rows[0].status).toBe('pending_courier');
    await h.owner.query(`UPDATE outbox_events SET next_attempt_at = now() WHERE topic='logistics.delivery_requested' AND processed_at IS NULL`);
    await pump();
    expect((await h.owner.query('SELECT status FROM deliveries WHERE id=$1', [d.deliveryId])).rows[0].status).toBe('courier_assigned');
  });

  it('collection orders need an ID check when the policy says so, and have no delivery', async () => {
    const nm = await as(['network_manager']); const ph = await activePharmacy(nm, 44.01, { controlled: true });
    const m = await member(44.0); const phys = await as(['physician']);
    const rx = (await issue(phys, await consult(phys, await intake(m)), { drugClass: 'controlled_tier_1', daysSupply: 7, delivery: false }).expect(201)).body;
    await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/verify`).set(ph.staff.auth).expect(200);
    const d = (await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/dispense`).set(ph.staff.auth).expect(200)).body;
    expect(d).toMatchObject({ collection: true, deliveryId: null });
    await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/collect`).set(ph.staff.auth).send({ idChecked: false }).expect(400);
    await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/collect`).set(ph.staff.auth).send({ idChecked: true }).expect(200);
    expect(await rxStatus(rx.id)).toBe('collected');
    expect((await h.owner.query('SELECT 1 FROM deliveries WHERE prescription_id=$1', [rx.id])).rowCount).toBe(0);
  });

  it('refuses to dispense a controlled drug if the pharmacy\'s authorisation lapsed after routing, and refuses expired orders', async () => {
    const nm = await as(['network_manager']); const ph = await activePharmacy(nm, 45.01, { controlled: true });
    const m = await member(45.0); const phys = await as(['physician']);
    const rx = (await issue(phys, await consult(phys, await intake(m)), { drugClass: 'controlled_tier_1', daysSupply: 7 }).expect(201)).body;
    await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/verify`).set(ph.staff.auth).expect(200);
    await h.owner.query(`UPDATE pharmacies SET controlled_authorised_until = $2 WHERE id=$1`, [ph.id, addDays(today(), -1)]);
    expect((await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/dispense`).set(ph.staff.auth).expect(409)).body.message).toMatch(/authorisation/);
    const m2 = await member(45.0); const phys2 = await as(['physician']);
    const rx2 = (await issue(phys2, await consult(phys2, await intake(m2))).expect(201)).body;
    await h.owner.query(`UPDATE prescriptions SET expires_at = now() - interval '1 minute' WHERE id=$1`, [rx2.id]);
    // the order may have routed to a different pharmacy; either way an expired order cannot be verified
    const owner = (await h.owner.query('SELECT pharmacy_id FROM prescriptions WHERE id=$1', [rx2.id])).rows[0].pharmacy_id;
    const staff = owner === ph.id ? ph.staff : await as(['pharmacy'], ['otp', 'mfa'], owner);
    expect((await http().post(`/api/v1/pharmacy/prescriptions/${rx2.id}/verify`).set(staff.auth).expect(409)).body.message).toMatch(/expired/);
  });

  it('a decline moves the order to the next pharmacy, never back; with none left it becomes unrouted', async () => {
    const nm = await as(['network_manager']);
    const first = await activePharmacy(nm, 46.01), second = await activePharmacy(nm, 46.05);
    const m = await member(46.0); const phys = await as(['physician']);
    const rx = (await issue(phys, await consult(phys, await intake(m))).expect(201)).body;
    expect((await h.owner.query('SELECT pharmacy_id FROM prescriptions WHERE id=$1', [rx.id])).rows[0].pharmacy_id).toBe(first.id);
    expect((await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/decline`).set(first.staff.auth).send({ reason: 'out of stock' }).expect(200)).body.status).toBe('routed');
    expect((await h.owner.query('SELECT pharmacy_id FROM prescriptions WHERE id=$1', [rx.id])).rows[0].pharmacy_id).toBe(second.id);
    await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/decline`).set(first.staff.auth).send({ reason: 'again please' }).expect(404);
    await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/decline`).set(second.staff.auth).send({ reason: 'cannot supply' }).expect(200);
    expect(await rxStatus(rx.id)).toBe('unrouted');
    expect((await h.owner.query('SELECT declined_pharmacy_ids d FROM prescriptions WHERE id=$1', [rx.id])).rows[0].d).toEqual([first.id, second.id]);
    await http().post(`/api/v1/pharmacy/prescriptions/${rx.id}/decline`).set(second.staff.auth).send({ reason: 'x' }).expect(400);
  });
});

describe('courier delivery and proof of handover', () => {
  it('completes only with the right code and the required proof; the code then disappears from the member view', async () => {
    const w = await toAssigned(50.0);
    expect(w.status).toBe('courier_assigned');
    expect((await hook(courierEv(w.ref, 'picked_up')).expect(200)).body.outcome).toBe('picked_up');
    const wrong = await hook(courierEv(w.ref, 'delivered', { code: '000000', signed: true })).expect(200);
    expect(wrong.body.outcome).toBe(w.code === '000000' ? 'delivered' : 'code_mismatch');
    if (w.code === '000000') return;
    expect((await h.owner.query('SELECT status FROM deliveries WHERE id=$1', [w.deliveryId])).rows[0].status).toBe('picked_up');
    expect((await hook(courierEv(w.ref, 'delivered', { code: w.code, signed: false })).expect(200)).body.outcome).toBe('proof_incomplete');
    expect((await hook(courierEv(w.ref, 'delivered', { code: w.code, signed: true })).expect(200)).body.outcome).toBe('delivered');
    expect(await rxStatus(w.rx.id)).toBe('delivered');
    const mine = (await http().get('/api/v1/members/me/prescriptions').set(w.m.auth).expect(200)).body[0];
    expect(mine.deliveryInfo).toMatchObject({ status: 'delivered', handoverCode: null });
    expect((await h.owner.query('SELECT status FROM delivery_events WHERE delivery_id=$1 ORDER BY id', [w.deliveryId])).rows.map((r) => r.status))
      .toEqual(['pending_courier', 'courier_assigned', 'picked_up', 'code_mismatch', 'proof_incomplete', 'delivered']);
  });

  it('a controlled drug also needs the rider\'s ID check, and the recipient must be the patient', async () => {
    const w = await toAssigned(51.0, { drugClass: 'controlled_tier_1', daysSupply: 7 }, { controlled: true });
    await hook(courierEv(w.ref, 'picked_up')).expect(200);
    expect((await hook(courierEv(w.ref, 'delivered', { code: w.code, signed: true, idChecked: false })).expect(200)).body.outcome).toBe('proof_incomplete');
    expect((await hook(courierEv(w.ref, 'delivered', { code: w.code, signed: true, idChecked: true })).expect(200)).body.outcome).toBe('delivered');
    const reqs = (await h.owner.query('SELECT requirements FROM deliveries WHERE id=$1', [w.deliveryId])).rows[0].requirements;
    expect(reqs).toMatchObject({ idCheckAtHandover: true, recipientMustBePatient: true });
  });

  it('locks the delivery after five wrong codes, even for the right code afterwards (needs operations)', async () => {
    const w = await toAssigned(52.0);
    await hook(courierEv(w.ref, 'picked_up')).expect(200);
    const wrongCode = w.code === '111111' ? '222222' : '111111';
    for (let i = 0; i < 5; i++) expect((await hook(courierEv(w.ref, 'delivered', { code: wrongCode, signed: true })).expect(200)).body.outcome).toBe('code_mismatch');
    expect((await hook(courierEv(w.ref, 'delivered', { code: w.code, signed: true })).expect(200)).body.outcome).toBe('locked');
    expect((await h.owner.query('SELECT status FROM deliveries WHERE id=$1', [w.deliveryId])).rows[0].status).toBe('picked_up');
  });

  it('rejects bad signatures and malformed bodies; handles duplicates, unknown references and out-of-order events', async () => {
    const w = await toAssigned(53.0);
    const body = courierEv(w.ref, 'picked_up');
    await hook(body, 'deadbeef').expect(401);
    await http().post('/api/v1/webhooks/courier').set('Content-Type', 'application/json').send(JSON.stringify(body)).expect(401);
    await hook({ nope: 1 }, courier.sign(Buffer.from('{"other":2}'))).expect(401);   // signed over different bytes
    await hook({ nope: 1 }).expect(400);
    await hook(courierEv(w.ref, 'teleported')).expect(400);
    expect((await hook(courierEv(w.ref, 'delivered', { code: w.code, signed: true })).expect(200)).body.outcome).toBe('invalid_transition');   // not picked up yet
    expect((await hook(courierEv('CR-UNKNOWN', 'picked_up')).expect(200)).body.outcome).toBe('unknown_reference');
    const first = courierEv(w.ref, 'picked_up');
    expect((await hook(first).expect(200)).body.outcome).toBe('picked_up');
    expect((await hook(first).expect(200)).body.outcome).toBe('duplicate_event');
    expect((await hook(courierEv(w.ref, 'picked_up')).expect(200)).body.outcome).toBe('invalid_transition');
    const rs = await Promise.all(Array.from({ length: 10 }, () => hook(first)));
    expect(rs.every((r) => r.body.outcome === 'duplicate_event')).toBe(true);
  });

  it('a failed delivery marks the order for operations and never completes later', async () => {
    const w = await toAssigned(54.0);
    await hook(courierEv(w.ref, 'picked_up')).expect(200);
    expect((await hook(courierEv(w.ref, 'failed')).expect(200)).body.outcome).toBe('failed');
    expect(await rxStatus(w.rx.id)).toBe('delivery_failed');
    expect((await hook(courierEv(w.ref, 'delivered', { code: w.code, signed: true })).expect(200)).body.outcome).toBe('invalid_transition');
    const ops = await as(['operations_manager']);
    const list = (await http().get('/api/v1/operations/deliveries').set(ops.auth).expect(200)).body;
    expect(list.find((d: { id: string }) => d.id === w.deliveryId)).toMatchObject({ status: 'failed', failureCount: 1 });
    expect(JSON.stringify(list)).not.toMatch(/Patient Close|Paracetamol|handover|code|phone/i);
    await http().get('/api/v1/operations/deliveries').set(w.m.auth).expect(403);
    await http().get('/api/v1/operations/deliveries').set((await as(['logistics'])).auth).expect(403);
  });

  it('records every step in an append-only event log, and every webhook outcome is audited', async () => {
    const w = await toAssigned(55.0);
    await hook(courierEv(w.ref, 'picked_up')).expect(200);
    await expect(h.owner.query('UPDATE delivery_events SET note=$2 WHERE delivery_id=$1', [w.deliveryId, 'x'])).rejects.toThrow(/append-only/);
    await expect(h.owner.query('DELETE FROM delivery_events WHERE delivery_id=$1', [w.deliveryId])).rejects.toThrow(/append-only/);
    expect((await h.owner.query(`SELECT 1 FROM audit_events WHERE action='delivery.picked_up' AND resource_id=$1`, [w.deliveryId])).rowCount).toBe(1);
  });

  it('mock courier endpoint drives the same signed path (dev only) and only for the member\'s own delivery', async () => {
    const w = await toAssigned(56.0); const other = await member(56.0);
    await http().post(`/api/v1/members/me/deliveries/${w.deliveryId}/mock-courier`).set(other.auth).send({ step: 'picked_up' }).expect(404);
    expect((await http().post(`/api/v1/members/me/deliveries/${w.deliveryId}/mock-courier`).set(w.m.auth).send({ step: 'picked_up' }).expect(200)).body.outcome).toBe('picked_up');
    expect((await http().post(`/api/v1/members/me/deliveries/${w.deliveryId}/mock-courier`).set(w.m.auth).send({ step: 'delivered', wrongCode: true }).expect(200)).body.outcome).toBe('code_mismatch');
    expect((await http().post(`/api/v1/members/me/deliveries/${w.deliveryId}/mock-courier`).set(w.m.auth).send({ step: 'delivered' }).expect(200)).body.outcome).toBe('delivered');
    await http().post(`/api/v1/members/me/deliveries/${w.deliveryId}/mock-courier`).set(w.m.auth).send({ step: 'flying' }).expect(400);
  });
});

describe('privacy and database enforcement', () => {
  it('members see only their own prescriptions; clinical content cannot be edited after issue', async () => {
    const nm = await as(['network_manager']); await activePharmacy(nm, 60.01);
    const a = await member(60.0), b = await member(60.0); const phys = await as(['physician']);
    const rx = (await issue(phys, await consult(phys, await intake(a))).expect(201)).body;
    expect((await http().get('/api/v1/members/me/prescriptions').set(b.auth).expect(200)).body).toEqual([]);
    expect((await h.db.tx((c) => c.query('SELECT id FROM prescriptions'), { userId: b.id })).rowCount).toBe(0);
    await expect(h.db.tx((c) => c.query(`UPDATE prescriptions SET status='dispensed' WHERE id=$1`, [rx.id]), { userId: a.id }).then((r) => { if (!r.rowCount) throw new Error('no rows'); })).rejects.toThrow();
    await expect(h.db.tx((c) => c.query(`UPDATE prescriptions SET drug_class='non_controlled', days_supply=999 WHERE id=$1`, [rx.id]), { userId: phys.id })).rejects.toThrow(/permission denied/);
    await expect(h.db.tx((c) => c.query(`UPDATE prescriptions SET items_enc='\\x00' WHERE id=$1`, [rx.id]), { userId: phys.id })).rejects.toThrow(/permission denied/);
    // a different physician cannot read it
    const other = await as(['physician']);
    expect((await h.db.tx((c) => c.query('SELECT id FROM prescriptions'), { userId: other.id })).rows.map((r) => r.id)).not.toContain(rx.id);
    // routing context is not available to someone with no relationship
    await expect(h.db.tx((c) => c.query('SELECT * FROM routing_context($1)', [a.id]), { userId: other.id }).then((r) => { if (!r.rowCount) throw new Error('empty'); })).rejects.toThrow();
    await expect(h.db.tx((c) => c.query('SELECT * FROM routing_context($1)', [a.id]), { userId: b.id }).then((r) => { if (!r.rowCount) throw new Error('empty'); })).rejects.toThrow();
  });

  it('no prescription or delivery text appears in the outbox or the audit log', async () => {
    const w = await toAssigned(61.0);
    const out = await h.owner.query(`SELECT payload FROM outbox_events WHERE topic='logistics.delivery_requested' AND payload->>'deliveryId'=$1`, [w.deliveryId]);
    expect(JSON.stringify(out.rows)).toBe(JSON.stringify([{ payload: { deliveryId: w.deliveryId } }]));
    const aud = JSON.stringify((await h.owner.query(`SELECT metadata, action FROM audit_events WHERE resource_id IN ($1,$2)`, [w.rx.id, w.deliveryId])).rows);
    expect(aud).not.toMatch(/Paracetamol|Patient Close|tablets/);
    expect(aud).not.toContain(w.code);
  });
});

describe('care for a dependant (family cover)', () => {
  it('the guardian asks for care for a registered dependant; the doctor sees who the patient is; cover and prescription stay with the guardian; nobody else\'s dependant can be used', async () => {
    const m = await member(40.1); const stranger = await member(40.2); const phys = await as(['physician']);
    const dep = (await http().post('/api/v1/members/me/dependants').set(m.auth).send({ fullName: 'Ama Bello', bornOn: '2019-04-02', relationship: 'child', guardianConsent: true }).expect(201)).body;
    const strangerDep = (await http().post('/api/v1/members/me/dependants').set(stranger.auth).send({ fullName: 'Tunde Ojo', bornOn: '2018-01-01', relationship: 'child', guardianConsent: true }).expect(201)).body;
    const depId = dep.id as string;
    // someone else's dependant, or an unknown one, is refused
    await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'fever since yesterday', dependantId: strangerDep.id }).expect(400);
    const intakeId = (await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'Main concern: fever since yesterday', dependantId: depId }).expect(201)).body.id as string;
    // the doctor reads it and sees the patient is the child
    const detail = (await http().get(`/api/v1/clinical/waiting/${intakeId}`).set(phys.auth).expect(200)).body;
    expect(detail.patient).toMatchObject({ forDependant: true, name: 'Ama Bello', relationship: 'child' });
    expect(detail.patient.ageYears).toBeGreaterThanOrEqual(6);
    const con = await consult(phys, intakeId);
    const open = (await http().get('/api/v1/clinical/consultations').set(phys.auth).expect(200)).body.find((c: { id: string }) => c.id === con);
    expect(open.patient).toMatchObject({ forDependant: true, name: 'Ama Bello' });
    const rx = (await issue(phys, con).expect(201)).body;
    const row = (await h.owner.query('SELECT member_user_id, dependant_id FROM prescriptions WHERE id=$1', [rx.id])).rows[0];
    expect(row).toMatchObject({ member_user_id: m.id, dependant_id: depId });                  // delivered to, and paid for by, the guardian
    // the guardian's history says who it was for; the audit trail carries no name
    const hist = (await http().get('/api/v1/members/me/history').set(m.auth).expect(200)).body.items[0];
    expect(hist.forWho).toBe('Ama Bello (child)');
    expect(JSON.stringify((await h.owner.query(`SELECT metadata FROM audit_events WHERE actor_user_id=$1`, [m.id])).rows)).not.toContain('Ama');
    // a normal request still has no dependant
    const self = await intake(m);
    expect((await http().get(`/api/v1/clinical/waiting/${self}`).set(phys.auth).expect(200)).body.patient).toEqual({ forDependant: false });
  });
});
