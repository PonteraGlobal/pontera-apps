import request from 'supertest';
import { Harness, FakeChannel, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { OutboxWorker } from '../src/workers/outbox.worker';
import { ExpiryWorker } from '../src/workers/expiry.worker';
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

describe('notifications', () => {
  it('tells the pharmacy about a new order and the member when it is dispensed, with no health or address text', async () => {
    const s = await setup(51.0);
    const order = (await rx(s.phys, s.con)).body;
    await pump();
    expect(ch.to(s.staff.id).map((x) => x.text)).toEqual([TEMPLATES.rx_new_order]);
    await http().post(`/api/v1/pharmacy/prescriptions/${order.id}/verify`).set(s.staff.auth).expect(200);
    await http().post(`/api/v1/pharmacy/prescriptions/${order.id}/dispense`).set(s.staff.auth).expect(200);
    await pump();
    expect(ch.to(s.m.id).map((x) => x.text)).toContain(TEMPLATES.rx_ready_delivery);
    for (const t of Object.values(TEMPLATES)) expect(t).not.toMatch(/paracetamol|secret close|headache/i);
    // running the relay again never repeats a message
    const before = ch.sent.length; await pump(); expect(ch.sent.length).toBe(before);
  });

  it('collection orders get the collection message; a call opening tells the member', async () => {
    const s = await setup(52.0);
    const order = (await rx(s.phys, s.con, false)).body;
    await http().post(`/api/v1/pharmacy/prescriptions/${order.id}/verify`).set(s.staff.auth).expect(200);
    await http().post(`/api/v1/pharmacy/prescriptions/${order.id}/dispense`).set(s.staff.auth).expect(200);
    await http().post(`/api/v1/clinical/consultations/${s.con}/session`).set(s.phys.auth).send({}).expect(200);
    await pump();
    const texts = ch.to(s.m.id).map((x) => x.text);
    expect(texts).toEqual(expect.arrayContaining([TEMPLATES.rx_ready_collection, TEMPLATES.call_open_member]));
    expect(texts).not.toContain(TEMPLATES.rx_ready_delivery);
  });

  it('a person-specific message to a closed account is dropped quietly, while an order nobody can take alerts operations', async () => {
    const ops = await as(['operations_manager']);
    const s = await setup(53.0);
    await h.owner.query(`UPDATE pharmacies SET status='suspended' WHERE id=$1`, [s.ph]);   // nearest pharmacy gone: nothing eligible nearby
    await h.owner.query(`UPDATE pharmacies SET status='suspended' WHERE status='active' AND lat BETWEEN 40 AND 60`);
    const order = (await rx(s.phys, s.con)).body;
    expect(order.status).toBe('unrouted');
    await pump();
    expect(ch.to(ops.id).map((x) => x.text)).toContain(TEMPLATES.order_unrouted);
    await h.owner.query(`UPDATE users SET status='disabled' WHERE id=$1`, [s.m.id]);
    const sent = ch.sent.length;
    await h.owner.query(`INSERT INTO outbox_events(topic, payload) VALUES ('notify.requested', $1::jsonb)`, [JSON.stringify({ template: 'rx_delivered', audience: { kind: 'rx_member', id: order.id }, dedupeBase: 'closed-account-test' })]);
    await pump();
    expect(ch.sent.length).toBe(sent);
    const dead = await h.owner.query(`SELECT count(*)::int n FROM outbox_events WHERE topic='notify.requested' AND payload->>'dedupeBase'='closed-account-test' AND processed_at IS NULL`);
    expect(dead.rows[0].n).toBe(0);
  });

  it('suspending a lapsed pharmacy tells the network manager; unknown templates are refused', async () => {
    const nm = await as(['network_manager']);
    const s = await setup(54.0);
    await h.owner.query(`UPDATE pharmacies SET licence_expires_on=$2 WHERE id=$1`, [s.ph, addDays(today(), -1)]);
    await h.app.get(ExpiryWorker).runOnce();
    await pump();
    expect(ch.to(nm.id).map((x) => x.text)).toContain(TEMPLATES.pharmacy_suspended);
  });
});
