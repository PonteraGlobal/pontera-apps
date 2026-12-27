import request from 'supertest';
import { Harness, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { ExpiryWorker } from '../src/workers/expiry.worker';
import { lagosToday } from '../src/members/members.controller';
import { addDays } from '@pontera/shared';

let h: Harness;
beforeAll(async () => { h = await bootApp(); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());
const today = () => lagosToday();

type Who = { id: string; auth: Record<string, string> };
async function as(roles: string[], factors = ['otp', 'mfa'], orgId?: string): Promise<Who> {
  const u = await seedUser(h, roles, orgId);
  const s = await h.app.get(SessionService).create(u.id, factors, null);
  const auth = { Authorization: `Bearer ${s.token}` };
  if (roles.length === 1 && roles[0] !== 'member') await http().post('/api/v1/auth/role/switch').set(auth).send({ role: roles[0] });
  return { id: u.id, auth };
}
let n = 0;
async function activePharmacy(nm: Who, lat: number) {
  const id = (await http().post('/api/v1/network/pharmacies').set(nm.auth).send({
    name: `Expiry Pharmacy ${++n}`, licenceNo: `EX-${Date.now()}-${n}`, licenceExpiresOn: addDays(today(), 365), addressText: '5 Pharmacy Road', state: 'Lagos', lat, lon: 3.35,
  }).expect(201)).body.id as string;
  await http().post(`/api/v1/network/pharmacies/${id}/verify-credentials`).set(nm.auth).expect(200);
  await http().post(`/api/v1/network/pharmacies/${id}/agreement`).set(nm.auth).send({ termsVersion: 'terms-v1', signedByName: 'P. Pharmacist', signedOn: today(), validUntil: addDays(today(), 365), evidenceRef: 'DOC' }).expect(200);
  return id;
}
async function routedPrescription(lat: number) {
  const nm = await as(['network_manager']);
  const pharmacyId = await activePharmacy(nm, lat);
  const m = await as(['member'], ['otp']);
  await h.owner.query(`INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'placeholder-v0',$2,$3)`, [m.id, addDays(today(), -400), addDays(today(), 200)]);
  await http().put('/api/v1/members/me/profile').set(m.auth).send({ dateOfBirth: '1990-05-05', address: { addressText: '9 Patient Close', lat, lon: 3.35 } }).expect(200);
  const intake = (await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'mild headache for two days' }).expect(201)).body.id;
  const phys = await as(['physician']);
  const con = (await http().post('/api/v1/clinical/consultations').set(phys.auth).send({ intakeId: intake }).expect(201)).body.id;
  const rx = (await http().post(`/api/v1/clinical/consultations/${con}/prescriptions`).set(phys.auth)
    .send({ items: [{ name: 'Paracetamol', dose: '500mg', instructions: 'two tablets' }], drugClass: 'non_controlled', daysSupply: 3, refills: 0, delivery: true }).expect(201)).body;
  return { pharmacyId, rxId: rx.id as string, m };
}
const status = async (t: 'prescriptions' | 'pharmacies', id: string) => (await h.owner.query(`SELECT status FROM ${t} WHERE id=$1`, [id])).rows[0].status as string;

describe('expiry sweep', () => {
  it('expires an old unfilled prescription, leaves current and dispensed ones alone, and is idempotent', async () => {
    const old = await routedPrescription(41.0);
    const fresh = await routedPrescription(42.0);
    await h.owner.query(`UPDATE prescriptions SET expires_at = now() - interval '1 day' WHERE id=$1`, [old.rxId]);
    const r = await h.app.get(ExpiryWorker).runOnce();
    expect(r.prescriptionsExpired).toBeGreaterThanOrEqual(1);
    expect(await status('prescriptions', old.rxId)).toBe('expired');
    expect(await status('prescriptions', fresh.rxId)).toBe('routed');
    const again = await h.app.get(ExpiryWorker).runOnce();
    expect(again.prescriptionsExpired).toBe(0);
    // a dispensed order is never expired, even past its date
    await h.owner.query(`UPDATE prescriptions SET status='dispensed', expires_at = now() - interval '1 day' WHERE id=$1`, [fresh.rxId]);
    await h.app.get(ExpiryWorker).runOnce();
    expect(await status('prescriptions', fresh.rxId)).toBe('dispensed');
    const audit = await h.owner.query(`SELECT count(*)::int n FROM audit_events WHERE action='sweep.expiry'`);
    expect(audit.rows[0].n).toBeGreaterThanOrEqual(1);
  });

  it('suspends a pharmacy whose licence expired, takes it out of routing, and reports stranded orders', async () => {
    const a = await routedPrescription(43.0);
    await h.owner.query(`UPDATE pharmacies SET licence_expires_on = $2 WHERE id=$1`, [a.pharmacyId, addDays(today(), -1)]);
    const r = await h.app.get(ExpiryWorker).runOnce();
    expect(r.pharmaciesSuspended).toBeGreaterThanOrEqual(1);
    expect(r.ordersStranded).toBeGreaterThanOrEqual(1);
    const row = (await h.owner.query('SELECT status, status_reason FROM pharmacies WHERE id=$1', [a.pharmacyId])).rows[0];
    expect(row).toEqual({ status: 'suspended', status_reason: 'licence expired' });
    const near = (await http().get('/api/v1/members/me/pharmacies/nearby?lat=43&lon=3.35').set(a.m.auth)).body;
    expect(JSON.stringify(near)).not.toContain(a.pharmacyId);
  });

  it('suspends a pharmacy whose agreement lapsed, and only active ones', async () => {
    const nm = await as(['network_manager']);
    const id = await activePharmacy(nm, 44.0);
    await h.owner.query(`UPDATE pharmacy_agreements SET signed_on = $2, valid_until = $3 WHERE pharmacy_id=$1`, [id, addDays(today(), -30), addDays(today(), -2)]);
    await h.app.get(ExpiryWorker).runOnce();
    expect((await h.owner.query('SELECT status, status_reason FROM pharmacies WHERE id=$1', [id])).rows[0]).toEqual({ status: 'suspended', status_reason: 'no current agreement' });
    const none = (await h.owner.query(`INSERT INTO pharmacies(name, licence_no, licence_expires_on, address_text, state, lat, lon) VALUES ('Applicant', $1, $2, 'x', 'Lagos', 1, 1) RETURNING id`, [`AP-${Date.now()}`, addDays(today(), -5)])).rows[0].id;
    await h.app.get(ExpiryWorker).runOnce();
    expect(await status('pharmacies', none)).toBe('applied');   // not active, so untouched
  });
});
