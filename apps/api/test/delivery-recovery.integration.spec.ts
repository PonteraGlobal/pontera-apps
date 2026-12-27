import request from 'supertest';
import { Harness, FakeChannel, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { OutboxWorker } from '../src/workers/outbox.worker';
import { TEMPLATES } from '../src/notify/templates';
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

describe('failed deliveries', () => {
  it('operations can try again; a new courier job is booked; the limit stops endless retries', async () => {
    const s = await setup(81.1); const ops = await as(['operations_manager']);
    const { rxId, deliveryId } = await rxOrder(s);
    const first = (await row(deliveryId)).courier_ref;
    await http().post(`/api/v1/operations/deliveries/${deliveryId}/retry`).set(ops.auth).expect(409);        // not failed yet
    for (let i = 1; i <= 3; i++) {
      await step(s, deliveryId, 'picked_up'); await step(s, deliveryId, 'failed');
      expect(await row(deliveryId)).toMatchObject({ status: 'failed', failure_count: i });
      expect((await h.owner.query('SELECT status FROM prescriptions WHERE id=$1', [rxId])).rows[0].status).toBe('delivery_failed');
      if (i < 3) {
        expect((await http().post(`/api/v1/operations/deliveries/${deliveryId}/retry`).set(ops.auth).expect(200)).body.result).toBe('retried');
        await pump();
        const r = await row(deliveryId);
        expect(r.status).toBe('courier_assigned'); expect(r.courier_ref).not.toBe(first);
        expect((await h.owner.query('SELECT status FROM prescriptions WHERE id=$1', [rxId])).rows[0].status).toBe('dispensed');
      }
    }
    const res = await http().post(`/api/v1/operations/deliveries/${deliveryId}/retry`).set(ops.auth).expect(409);
    expect(res.body.message).toMatch(/limit reached/);
    const ev = (await h.owner.query(`SELECT source, note FROM delivery_events WHERE delivery_id=$1 AND source='operations'`, [deliveryId])).rows;
    expect(ev).toHaveLength(2);
  });

  it('operations can turn it into a pick-up: the member is told, the pharmacy hands it over, and nothing else is possible', async () => {
    const s = await setup(82.1); const ops = await as(['operations_manager']);
    const { rxId, deliveryId } = await rxOrder(s);
    await step(s, deliveryId, 'picked_up'); await step(s, deliveryId, 'failed');
    await pump(); ch.sent.length = 0;
    expect((await http().post(`/api/v1/operations/deliveries/${deliveryId}/to-collection`).set(ops.auth).expect(200)).body.result).toBe('collection');
    await pump();
    expect(ch.to(s.m.id).map((x) => x.text)).toEqual([TEMPLATES.rx_ready_collection]);
    expect((await h.owner.query('SELECT status, delivery, delivery_enc FROM prescriptions WHERE id=$1', [rxId])).rows[0]).toEqual({ status: 'dispensed', delivery: false, delivery_enc: null });
    await http().post(`/api/v1/operations/deliveries/${deliveryId}/retry`).set(ops.auth).expect(409);          // delivery is over
    await http().post(`/api/v1/operations/deliveries/${deliveryId}/to-collection`).set(ops.auth).expect(409);  // and cannot be converted twice
    await http().post(`/api/v1/pharmacy/prescriptions/${rxId}/collect`).set(s.staff.auth).send({ idChecked: true }).expect(200);
  });

  it('never moves a controlled medicine automatically, and only operations can do any of this', async () => {
    const s = await setup(83.1); const ops = await as(['operations_manager']);
    const { rxId, deliveryId } = await rxOrder(s);
    await step(s, deliveryId, 'picked_up'); await step(s, deliveryId, 'failed');
    await h.owner.query('UPDATE prescriptions SET controlled = true WHERE id=$1', [rxId]);
    const r = await http().post(`/api/v1/operations/deliveries/${deliveryId}/to-collection`).set(ops.auth).expect(409);
    expect(r.body.message).toMatch(/controlled/);
    expect((await h.owner.query('SELECT delivery FROM prescriptions WHERE id=$1', [rxId])).rows[0].delivery).toBe(true);
    for (const who of [s.m, s.phys, s.staff, await as(['network_manager'])]) {
      await http().post(`/api/v1/operations/deliveries/${deliveryId}/retry`).set(who.auth).expect(403);
      await http().post(`/api/v1/operations/deliveries/${deliveryId}/to-collection`).set(who.auth).expect(403);
    }
    await http().post(`/api/v1/operations/deliveries/${deliveryId}/retry`).expect(401);
    await http().post(`/api/v1/operations/deliveries/${rxId}/retry`).set(ops.auth).expect(404);               // not a delivery id
    const trail = (await h.owner.query(`SELECT action, outcome FROM audit_events WHERE resource_id=$1 AND action LIKE 'delivery.%' ORDER BY seq`, [deliveryId])).rows;
    expect(trail).toContainEqual({ action: 'delivery.collection', outcome: 'denied' });
  });
});
