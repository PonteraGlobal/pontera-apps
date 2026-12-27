import request from 'supertest';
import { Harness, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { TELEMED } from '../src/common/tokens';
import { MockTelemedicine } from '../src/telemedicine/telemedicine';
import { lagosToday } from '../src/members/members.controller';
import { addDays } from '@pontera/shared';

let h: Harness;
let tele: MockTelemedicine;
beforeAll(async () => { h = await bootApp(); tele = h.app.get(TELEMED) as MockTelemedicine; });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());
const today = () => lagosToday();

type Who = { id: string; phone: string; auth: Record<string, string> };
async function as(roles: string[], factors = ['otp', 'mfa']): Promise<Who> {
  const u = await seedUser(h, roles);
  const s = await h.app.get(SessionService).create(u.id, factors, null);
  const auth = { Authorization: `Bearer ${s.token}` };
  if (roles.length === 1 && roles[0] !== 'member') await http().post('/api/v1/auth/role/switch').set(auth).send({ role: roles[0] });
  return { ...u, auth };
}
async function openConsultation() {
  const m = await as(['member'], ['otp']);
  await h.owner.query(`INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'placeholder-v0',$2,$3)`, [m.id, addDays(today(), -400), addDays(today(), 200)]);
  const intake = (await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'mild headache for two days' }).expect(201)).body.id as string;
  const phys = await as(['physician']);
  const id = (await http().post('/api/v1/clinical/consultations').set(phys.auth).send({ intakeId: intake }).expect(201)).body.id as string;
  return { m, phys, id };
}
const hook = (obj: unknown, sig?: string) => {
  const body = Buffer.from(JSON.stringify(obj));
  return http().post('/api/v1/webhooks/telemedicine').set('Content-Type', 'application/json').set('x-telemed-signature', sig ?? tele.sign(body)).send(body.toString());
};
let ev = 0;
const evt = (session: string, type: string) => ({ id: `t${Date.now()}-${++ev}`, session, type });
const state = async (id: string) => (await h.owner.query('SELECT session_state, session_ref, channel, provider FROM consultations WHERE id=$1', [id])).rows[0];

describe('opening a call', () => {
  it('the physician opens a session; it is idempotent, mock-labelled and sends the vendor no health data', async () => {
    const { phys, id } = await openConsultation();
    const a = (await http().post(`/api/v1/clinical/consultations/${id}/session`).set(phys.auth).send({ mode: 'voice' }).expect(200)).body;
    expect(a).toMatchObject({ id, channel: 'voice', state: 'created', provider: 'mock-telemedicine', live: false });
    const b = (await http().post(`/api/v1/clinical/consultations/${id}/session`).set(phys.auth).send({}).expect(200)).body;
    expect(b.channel).toBe('voice');                                   // second call returns the same session
    expect((await state(id)).session_ref).toMatch(/^TS-/);
    const sent = tele.sessions.filter((s) => s.reference === id);
    expect(sent).toEqual([{ reference: id, mode: 'voice' }]);          // one session, only an opaque id and the mode
    const audit = await h.owner.query(`SELECT count(*)::int n FROM audit_events WHERE resource_id=$1 AND action='telemedicine.session_created'`, [id]);
    expect(audit.rows[0].n).toBe(1);
  });

  it('refuses other people and other roles, and a vendor outage can be retried', async () => {
    const { m, phys, id } = await openConsultation();
    await http().post(`/api/v1/clinical/consultations/${id}/session`).set(m.auth).send({}).expect(403);
    await http().post(`/api/v1/clinical/consultations/${id}/session`).set((await as(['triage_nurse'])).auth).send({}).expect(403);
    await http().post(`/api/v1/clinical/consultations/${id}/session`).set((await as(['physician'])).auth).send({}).expect(404);   // not their consultation
    await http().post(`/api/v1/clinical/consultations/${id}/session`).set(phys.auth).send({ mode: 'hologram' }).expect(400);
    tele.failNext = true;
    await http().post(`/api/v1/clinical/consultations/${id}/session`).set(phys.auth).send({}).expect(503);
    expect((await state(id)).session_state).toBe('none');
    await http().post(`/api/v1/clinical/consultations/${id}/session`).set(phys.auth).send({}).expect(200);
  });

  it('cannot open a call on a completed consultation', async () => {
    const { phys, id } = await openConsultation();
    await http().post(`/api/v1/clinical/consultations/${id}/complete`).set(phys.auth).expect(200);
    await http().post(`/api/v1/clinical/consultations/${id}/session`).set(phys.auth).send({}).expect(409);
  });
});

describe('joining', () => {
  it('both parties get a short-lived link for their own side; nobody else does; none before the call is open', async () => {
    const { m, phys, id } = await openConsultation();
    await http().post(`/api/v1/members/me/consultations/${id}/join`).set(m.auth).expect(409);        // no call yet
    await http().post(`/api/v1/clinical/consultations/${id}/session`).set(phys.auth).send({}).expect(200);
    const mine = (await http().get('/api/v1/members/me/consultations').set(m.auth).expect(200)).body;
    expect(mine).toEqual([expect.objectContaining({ id, channel: 'video', state: 'created' })]);
    const ml = (await http().post(`/api/v1/members/me/consultations/${id}/join`).set(m.auth).expect(200)).body;
    const pl = (await http().post(`/api/v1/clinical/consultations/${id}/join`).set(phys.auth).expect(200)).body;
    expect(ml.url).toContain('as=member'); expect(pl.url).toContain('as=clinician');
    expect(new Date(ml.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(new Date(ml.expiresAt).getTime()).toBeLessThanOrEqual(Date.now() + 301_000);
    expect(ml.url).not.toBe((await http().post(`/api/v1/members/me/consultations/${id}/join`).set(m.auth).expect(200)).body.url);   // fresh each time
    const stored = await h.owner.query(`SELECT count(*)::int n FROM consultations WHERE id=$1 AND (provider || session_ref || channel) LIKE '%as=%'`, [id]);
    expect(stored.rows[0].n).toBe(0);                                                                   // links are never stored
    const other = await as(['member'], ['otp']);
    await http().post(`/api/v1/members/me/consultations/${id}/join`).set(other.auth).expect(404);       // RLS hides it
    await http().post(`/api/v1/clinical/consultations/${id}/join`).set((await as(['physician'])).auth).expect(404);
    expect((await http().get('/api/v1/members/me/consultations').set(other.auth).expect(200)).body).toEqual([]);
    await http().post(`/api/v1/clinical/consultations/${id}/join`).set(m.auth).expect(403);
  });

  it('no links once the consultation is completed, and completing ends the session state', async () => {
    const { m, phys, id } = await openConsultation();
    await http().post(`/api/v1/clinical/consultations/${id}/session`).set(phys.auth).send({}).expect(200);
    await http().post(`/api/v1/clinical/consultations/${id}/complete`).set(phys.auth).expect(200);
    expect((await state(id)).session_state).toBe('ended');
    await http().post(`/api/v1/members/me/consultations/${id}/join`).set(m.auth).expect(409);
  });
});

describe('vendor webhook', () => {
  it('rejects bad or missing signatures and malformed events', async () => {
    const { phys, id } = await openConsultation();
    await http().post(`/api/v1/clinical/consultations/${id}/session`).set(phys.auth).send({}).expect(200);
    const ref = (await state(id)).session_ref as string;
    await hook(evt(ref, 'started'), 'f'.repeat(64)).expect(401);
    await http().post('/api/v1/webhooks/telemedicine').set('Content-Type', 'application/json').send(JSON.stringify(evt(ref, 'started'))).expect(401);
    await hook({ nonsense: true }).expect(400);
    await hook(evt(ref, 'exploded')).expect(400);
    expect((await state(id)).session_state).toBe('created');
  });

  it('moves created -> live -> ended once, ignores duplicates and late events, and tolerates unknown sessions', async () => {
    const { phys, id } = await openConsultation();
    await http().post(`/api/v1/clinical/consultations/${id}/session`).set(phys.auth).send({}).expect(200);
    const ref = (await state(id)).session_ref as string;
    const started = evt(ref, 'started');
    expect((await hook(started).expect(200)).body.outcome).toBe('started');
    expect((await state(id)).session_state).toBe('live');
    expect((await hook(started).expect(200)).body.outcome).toBe('duplicate_event');       // same event again
    expect((await hook(evt(ref, 'ended')).expect(200)).body.outcome).toBe('ended');
    expect((await hook(evt(ref, 'started')).expect(200)).body.outcome).toBe('invalid_transition');   // late "started" cannot reopen it
    expect((await state(id)).session_state).toBe('ended');
    expect((await hook(evt('TS-UNKNOWN', 'started')).expect(200)).body.outcome).toBe('unknown_reference');
  });
});
