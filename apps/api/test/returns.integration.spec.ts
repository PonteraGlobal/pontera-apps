import request from 'supertest';
import { Harness, FakeChannel, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { OutboxWorker } from '../src/workers/outbox.worker';
import { lagosToday } from '../src/members/members.controller';
import { addDays } from '@pontera/shared';

let h: Harness; const ch = new FakeChannel('sms', true);
beforeAll(async () => { h = await bootApp({ channels: [ch] }); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());
const today = () => lagosToday();
const pump = async () => { for (let i = 0; i < 40; i++) { const r = await h.app.get(OutboxWorker).runOnce(100); if (r.claimed === 0) break; } };

type Who = { id: string; auth: Record<string, string> };
async function as(roles: string[], factors = ['otp', 'mfa'], orgId?: string): Promise<Who> {
  const u = await seedUser(h, roles, orgId);
  const s = await h.app.get(SessionService).create(u.id, factors, null);
  const auth = { Authorization: `Bearer ${s.token}` };
  if (roles.length === 1 && roles[0] !== 'member') await http().post('/api/v1/auth/role/switch').set(auth).send({ role: roles[0] });
  return { id: u.id, auth };
}
async function setup(lat: number) {
  const nm = await as(['network_manager']);
  const ph = (await http().post('/api/v1/network/pharmacies').set(nm.auth).send({ name: `Notify Pharmacy ${lat}`, licenceNo: `NT-${Date.now()}-${lat}`, licenceExpiresOn: addDays(today(), 365), addressText: '5 Road', state: 'Lagos', lat, lon: 3.35 }).expect(201)).body.id as string;
  await http().post(`/api/v1/network/pharmacies/${ph}/verify-credentials`).set(nm.auth).expect(200);
  await http().post(`/api/v1/network/pharmacies/${ph}/agreement`).set(nm.auth).send({ termsVersion: 'terms-v1', signedByName: 'P. Pharmacist', signedOn: today(), validUntil: addDays(today(), 365), evidenceRef: 'DOC' }).expect(200);
  const staff = await as(['pharmacy'], ['otp', 'mfa'], ph);
  const m = await as(['member'], ['otp']);
  await h.owner.query(`INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'placeholder-v0',$2,$3)`, [m.id, addDays(today(), -400), addDays(today(), 200)]);
  await http().put('/api/v1/members/me/profile').set(m.auth).send({ dateOfBirth: '1990-05-05', address: { addressText: '9 Secret Close', lat, lon: 3.35 } }).expect(200);
  const intake = (await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'mild headache for two days' }).expect(201)).body.id;
  const phys = await as(['physician']);
  const con = (await http().post('/api/v1/clinical/consultations').set(phys.auth).send({ intakeId: intake }).expect(201)).body.id;
  return { ph, staff, m, phys, con };
}
const rx = (phys: Who, con: string, delivery = true) => http().post(`/api/v1/clinical/consultations/${con}/prescriptions`).set(phys.auth)
  .send({ items: [{ name: 'Paracetamol', dose: '500mg', instructions: 'two tablets' }], drugClass: 'non_controlled', daysSupply: 3, refills: 0, delivery }).expect(201);


const rxOrder = async (s: Awaited<ReturnType<typeof setup>>) => {
  const order = (await rx(s.phys, s.con)).body;
  await http().post(`/api/v1/pharmacy/prescriptions/${order.id}/verify`).set(s.staff.auth).expect(200);
  const d = (await http().post(`/api/v1/pharmacy/prescriptions/${order.id}/dispense`).set(s.staff.auth).expect(200)).body;
  await pump();
  return { rxId: order.id as string, deliveryId: d.deliveryId as string };
};
const step = (s: { m: Who }, deliveryId: string, st: string) => http().post(`/api/v1/members/me/deliveries/${deliveryId}/mock-courier`).set(s.m.auth).send({ step: st }).expect(200);
const row = async (id: string) => (await h.owner.query('SELECT status, failure_count, courier_ref FROM deliveries WHERE id=$1', [id])).rows[0];


describe('medicine that comes back to the pharmacy', () => {
  it('a failed delivery can be taken back, quarantined, then destroyed with a note; it can no longer be retried', async () => {
    const s = await setup(84.1); const ops = await as(['operations_manager']);
    const { rxId, deliveryId } = await rxOrder(s);
    await http().post(`/api/v1/pharmacy/returns/${rxId}/receive`).set(s.staff.auth).expect(409);                 // not failed: nothing to take back
    await step(s, deliveryId, 'picked_up'); await step(s, deliveryId, 'failed');
    const list = (await http().get('/api/v1/pharmacy/returns').set(s.staff.auth).expect(200)).body;
    expect(list.holdDays).toBe(15);
    expect(list.eligible.map((e: { id: string }) => e.id)).toEqual([rxId]);
    expect(JSON.stringify(list)).not.toMatch(/Secret Close|items/);                                               // no patient details
    expect((await http().post(`/api/v1/pharmacy/returns/${rxId}/receive`).set(s.staff.auth).expect(200)).body.state).toBe('quarantined');
    await http().post(`/api/v1/pharmacy/returns/${rxId}/receive`).set(s.staff.auth).expect(409);                  // once only
    await http().post(`/api/v1/operations/deliveries/${deliveryId}/retry`).set(ops.auth).expect(409);
    await http().post(`/api/v1/operations/deliveries/${deliveryId}/to-collection`).set(ops.auth).expect(409);
    await http().post(`/api/v1/pharmacy/returns/${rxId}/resolve`).set(s.staff.auth).send({ outcome: 'destroyed', note: 'x' }).expect(400);
    await http().post(`/api/v1/pharmacy/returns/${rxId}/resolve`).set(s.staff.auth).send({ outcome: 'restocked', note: 'put back' }).expect(400);   // there is no restock
    await http().post(`/api/v1/pharmacy/returns/${rxId}/resolve`).set(s.staff.auth).send({ outcome: 'destroyed', note: 'destroyed on site, logged' }).expect(200);
    await http().post(`/api/v1/pharmacy/returns/${rxId}/resolve`).set(s.staff.auth).send({ outcome: 'returned_to_supplier', note: 'changed my mind' }).expect(409);
    const after = (await http().get('/api/v1/pharmacy/returns').set(s.staff.auth).expect(200)).body;
    expect(after.eligible).toEqual([]);
    expect(after.recorded[0]).toMatchObject({ id: rxId, state: 'destroyed', reason: 'delivery_failed' });
    const trail = (await h.owner.query(`SELECT action, outcome, metadata FROM audit_events WHERE resource_id=$1 AND action LIKE 'medicine.%' ORDER BY seq`, [rxId])).rows;
    expect(trail.map((t) => `${t.action}:${t.outcome}`)).toContain('medicine.return_resolved:success');
    expect(JSON.stringify(trail)).not.toMatch(/destroyed on site/);                                               // the note stays out of the audit trail
  });

  it('a pick-up order can only be taken back after the 15-day hold', async () => {
    const s = await setup(85.1);
    const order = (await rx(s.phys, s.con, false)).body;
    await http().post(`/api/v1/pharmacy/prescriptions/${order.id}/verify`).set(s.staff.auth).expect(200);
    await http().post(`/api/v1/pharmacy/prescriptions/${order.id}/dispense`).set(s.staff.auth).expect(200);
    expect((await http().get('/api/v1/pharmacy/returns').set(s.staff.auth).expect(200)).body.eligible).toEqual([]);
    await http().post(`/api/v1/pharmacy/returns/${order.id}/receive`).set(s.staff.auth).expect(409);
    await h.owner.query(`UPDATE prescriptions SET dispensed_at = now() - interval '16 days' WHERE id=$1`, [order.id]);
    expect((await http().get('/api/v1/pharmacy/returns').set(s.staff.auth).expect(200)).body.eligible.map((e: { id: string }) => e.id)).toEqual([order.id]);
    await http().post(`/api/v1/pharmacy/returns/${order.id}/receive`).set(s.staff.auth).expect(200);
    await http().post(`/api/v1/pharmacy/returns/${order.id}/resolve`).set(s.staff.auth).send({ outcome: 'returned_to_supplier', note: 'back to wholesaler' }).expect(200);
  });

  it('controlled medicines need a fuller note; other pharmacies and other roles are shut out', async () => {
    const s = await setup(86.1); const other = await setup(86.2);
    const { rxId, deliveryId } = await rxOrder(s);
    await step(s, deliveryId, 'picked_up'); await step(s, deliveryId, 'failed');
    await h.owner.query('UPDATE prescriptions SET controlled = true WHERE id=$1', [rxId]);
    await http().post(`/api/v1/pharmacy/returns/${rxId}/receive`).set(other.staff.auth).expect(404);              // someone else's order
    expect((await http().get('/api/v1/pharmacy/returns').set(other.staff.auth).expect(200)).body.eligible).toEqual([]);
    for (const who of [s.m, s.phys, await as(['operations_manager'])]) {
      await http().post(`/api/v1/pharmacy/returns/${rxId}/receive`).set(who.auth).expect(403);
      await http().get('/api/v1/pharmacy/returns').set(who.auth).expect(403);
    }
    await http().post(`/api/v1/pharmacy/returns/${rxId}/receive`).expect(401);
    await http().post(`/api/v1/pharmacy/returns/${rxId}/receive`).set(s.staff.auth).expect(200);
    await http().post(`/api/v1/pharmacy/returns/${rxId}/resolve`).set(other.staff.auth).send({ outcome: 'destroyed', note: 'not my stock at all' }).expect(404);
    const short = await http().post(`/api/v1/pharmacy/returns/${rxId}/resolve`).set(s.staff.auth).send({ outcome: 'destroyed', note: 'ok done' }).expect(400);
    expect(short.body.message).toMatch(/controlled/);
    await http().post(`/api/v1/pharmacy/returns/${rxId}/resolve`).set(s.staff.auth).send({ outcome: 'destroyed', note: 'destroyed, witnessed by pharmacist in charge' }).expect(200);
    expect((await h.owner.query('SELECT controlled, state FROM returned_medicine WHERE prescription_id=$1', [rxId])).rows[0]).toEqual({ controlled: true, state: 'destroyed' });
  });
});
