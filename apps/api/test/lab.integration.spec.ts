import request from 'supertest';
import { Harness, FakeChannel, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { LAB } from '../src/common/tokens';
import { MockLab } from '../src/labs/lab';
import { OutboxWorker } from '../src/workers/outbox.worker';
import { TEMPLATES } from '../src/notify/templates';

let h: Harness; let lab: MockLab; const ch = new FakeChannel('sms', true);
beforeAll(async () => { h = await bootApp({ channels: [ch] }); lab = h.app.get(LAB) as MockLab; });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());
const pump = async () => { for (let i = 0; i < 40; i++) { const r = await h.app.get(OutboxWorker).runOnce(100); if (r.claimed === 0) break; } };

type Who = { id: string; auth: Record<string, string> };
async function as(roles: string[], factors = ['otp', 'mfa']): Promise<Who> {
  const u = await seedUser(h, roles);
  const s = await h.app.get(SessionService).create(u.id, factors, null);
  const auth = { Authorization: `Bearer ${s.token}` };
  if (roles.length === 1 && roles[0] !== 'member') await http().post('/api/v1/auth/role/switch').set(auth).send({ role: roles[0] });
  return { id: u.id, auth };
}
async function consultation() {
  const m = await as(['member'], ['otp']);
  await h.owner.query(`INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'placeholder-v0',current_date-400,current_date+200)`, [m.id]);
  const intake = (await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'mild headache for two days' }).expect(201)).body.id;
  const phys = await as(['physician']);
  const con = (await http().post('/api/v1/clinical/consultations').set(phys.auth).send({ intakeId: intake }).expect(201)).body.id as string;
  return { m, phys, con };
}
const hook = (obj: unknown, sig?: string) => {
  const body = Buffer.from(JSON.stringify(obj));
  return http().post('/api/v1/webhooks/lab').set('Content-Type', 'application/json').set('x-lab-signature', sig ?? lab.sign(body)).send(body.toString());
};
let n = 0;
const result = (ref: string, flag = 'normal') => ({ id: `r${Date.now()}-${++n}`, reference: ref, results: [{ code: 'RANDOM_GLUCOSE', value: '5.2', unit: 'mmol/L', low: 3.9, high: 7.8, flag }] });
async function sentOrder(tests = ['RANDOM_GLUCOSE']) {
  const s = await consultation();
  const o = (await http().post(`/api/v1/clinical/consultations/${s.con}/lab-orders`).set(s.phys.auth).send({ tests }).expect(201)).body;
  await pump();
  const ref = (await h.owner.query('SELECT provider_ref, status FROM lab_orders WHERE id=$1', [o.id])).rows[0];
  return { ...s, id: o.id as string, ref: ref.provider_ref as string, status: ref.status as string };
}

describe('lab orders', () => {
  it('lists the catalogue, orders tests, and sends the lab only an opaque reference and test codes', async () => {
    const s = await consultation();
    const cat = (await http().get('/api/v1/clinical/lab-catalogue').set(s.phys.auth).expect(200)).body as { code: string; placeholder: boolean }[];
    expect(cat.map((c) => c.code)).toContain('FBC'); expect(cat.every((c) => c.placeholder)).toBe(true);
    const o = (await http().post(`/api/v1/clinical/consultations/${s.con}/lab-orders`).set(s.phys.auth).send({ tests: ['FBC', 'FBC', 'URINALYSIS'] }).expect(201)).body;
    expect(o.tests).toEqual(['FBC', 'URINALYSIS']);                       // duplicates collapsed
    await pump();
    expect((await h.owner.query('SELECT status, provider FROM lab_orders WHERE id=$1', [o.id])).rows[0]).toEqual({ status: 'sent', provider: 'mock-lab' });
    expect(lab.orders.filter((x) => x.reference === o.id)).toEqual([{ reference: o.id, tests: ['FBC', 'URINALYSIS'] }]);
  });

  it('refuses unknown tests, other roles, other physicians, and closed consultations', async () => {
    const s = await consultation();
    await http().post(`/api/v1/clinical/consultations/${s.con}/lab-orders`).set(s.phys.auth).send({ tests: ['NOPE_TEST'] }).expect(400);
    await http().post(`/api/v1/clinical/consultations/${s.con}/lab-orders`).set(s.phys.auth).send({ tests: [] }).expect(400);
    await http().post(`/api/v1/clinical/consultations/${s.con}/lab-orders`).set(s.m.auth).send({ tests: ['FBC'] }).expect(403);
    await http().post(`/api/v1/clinical/consultations/${s.con}/lab-orders`).set((await as(['physician'])).auth).send({ tests: ['FBC'] }).expect(404);
    await http().post(`/api/v1/clinical/consultations/${s.con}/complete`).set(s.phys.auth).expect(200);
    await http().post(`/api/v1/clinical/consultations/${s.con}/lab-orders`).set(s.phys.auth).send({ tests: ['FBC'] }).expect(404);
  });

  it('retries when the lab is down and does not double-send', async () => {
    const s = await consultation();
    lab.failNext = true;
    const o = (await http().post(`/api/v1/clinical/consultations/${s.con}/lab-orders`).set(s.phys.auth).send({ tests: ['FBC'] }).expect(201)).body;
    await h.app.get(OutboxWorker).runOnce(100);
    expect((await h.owner.query('SELECT status FROM lab_orders WHERE id=$1', [o.id])).rows[0].status).toBe('ordered');
    await h.owner.query(`UPDATE outbox_events SET next_attempt_at = now() WHERE topic='lab.order_requested' AND payload->>'orderId'=$1`, [o.id]);
    await pump();
    expect((await h.owner.query('SELECT status FROM lab_orders WHERE id=$1', [o.id])).rows[0].status).toBe('sent');
    expect(lab.orders.filter((x) => x.reference === o.id).length).toBe(1);
  });
});

describe('lab results', () => {
  it('only a correctly signed result is accepted; duplicates and unknown references are harmless', async () => {
    const o = await sentOrder();
    const ev = result(o.ref);
    await hook(ev, 'f'.repeat(64)).expect(401);
    await hook({ nonsense: 1 }).expect(400);
    await hook({ ...ev, results: [{ code: 'x', value: 1, flag: 'normal' }] }).expect(400);
    expect((await hook(ev).expect(200)).body.outcome).toBe('resulted');
    expect((await hook(ev).expect(200)).body.outcome).toBe('duplicate_event');
    expect((await hook(result(o.ref)).expect(200)).body.outcome).toBe('invalid_transition');      // a second, different result cannot overwrite
    expect((await hook(result('LB-UNKNOWN')).expect(200)).body.outcome).toBe('unknown_reference');
  });

  it('results are encrypted, hidden from the member until the physician releases them, then visible, once', async () => {
    const o = await sentOrder();
    await hook(result(o.ref)).expect(200);
    const raw = (await h.owner.query('SELECT results_enc FROM lab_orders WHERE id=$1', [o.id])).rows[0].results_enc as Buffer;
    expect(raw.toString('utf8')).not.toContain('RANDOM_GLUCOSE');
    expect((await http().get('/api/v1/members/me/lab-results').set(o.m.auth).expect(200)).body).toEqual([]);      // not yet released
    const d = (await http().get(`/api/v1/clinical/lab-orders/${o.id}`).set(o.phys.auth).expect(200)).body;
    expect(d.results[0]).toMatchObject({ code: 'RANDOM_GLUCOSE', value: '5.2', flag: 'normal' });
    expect((await h.owner.query(`SELECT count(*)::int n FROM audit_events WHERE action='lab.result_read' AND resource_id=$1`, [o.id])).rows[0].n).toBe(1);
    await http().post(`/api/v1/clinical/lab-orders/${o.id}/release`).set((await as(['physician'])).auth).expect(409);   // not their order
    await http().post(`/api/v1/clinical/lab-orders/${o.id}/release`).set(o.phys.auth).expect(200);
    await http().post(`/api/v1/clinical/lab-orders/${o.id}/release`).set(o.phys.auth).expect(409);                    // once
    const mine = (await http().get('/api/v1/members/me/lab-results').set(o.m.auth).expect(200)).body;
    expect(mine).toEqual([expect.objectContaining({ id: o.id, results: [expect.objectContaining({ code: 'RANDOM_GLUCOSE', value: '5.2' })] })]);
    expect((await http().get('/api/v1/members/me/lab-results').set((await as(['member'], ['otp'])).auth).expect(200)).body).toEqual([]);   // other members see nothing
  });

  it('cannot release before a result arrives', async () => {
    const o = await sentOrder();
    await http().post(`/api/v1/clinical/lab-orders/${o.id}/release`).set(o.phys.auth).expect(409);
  });

  it('alerts the physician (critical gets the urgent wording) and the member only after release; no health text in messages', async () => {
    const o = await sentOrder();
    await hook(result(o.ref, 'critical')).expect(200);
    await pump();
    expect(ch.to(o.phys.id).map((x) => x.text)).toContain(TEMPLATES.lab_critical_physician);
    expect(ch.to(o.m.id).map((x) => x.text)).not.toContain(TEMPLATES.lab_released_member);
    await http().post(`/api/v1/clinical/lab-orders/${o.id}/release`).set(o.phys.auth).expect(200);
    await pump();
    expect(ch.to(o.m.id).map((x) => x.text)).toContain(TEMPLATES.lab_released_member);
    for (const t of [TEMPLATES.lab_critical_physician, TEMPLATES.lab_result_physician, TEMPLATES.lab_released_member]) expect(t).not.toMatch(/glucose|mmol|\d/i);
  });

  it('dev mock lab can play the lab, normal and critical, through the signed path', async () => {
    const a = await sentOrder(['RANDOM_GLUCOSE']);
    await http().post(`/api/v1/clinical/lab-orders/${a.id}/mock-result`).set(a.phys.auth).send({ critical: true }).expect(200);
    expect((await h.owner.query('SELECT status, critical FROM lab_orders WHERE id=$1', [a.id])).rows[0]).toEqual({ status: 'resulted', critical: true });
    await http().post(`/api/v1/clinical/lab-orders/${a.id}/mock-result`).set(a.phys.auth).send({}).expect(409);
    await http().post(`/api/v1/clinical/lab-orders/${a.id}/mock-result`).set(a.m.auth).send({}).expect(403);
  });
});
