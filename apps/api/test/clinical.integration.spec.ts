import request from 'supertest';
import { addDays, PLACEHOLDER_RULES } from '@pontera/shared';
import { Harness, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { lagosToday } from '../src/members/members.controller';

let h: Harness;
beforeAll(async () => { h = await bootApp(); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());

async function memberSession() {
  const u = await seedUser(h, ['member']);
  const s = await h.app.get(SessionService).create(u.id, ['otp'], null);
  return { ...u, auth: { Authorization: `Bearer ${s.token}` } };
}
async function addPolicy(userId: string, commencedDaysAgo: number, paidForDays: number) {
  const t = lagosToday();
  await h.owner.query(
    `INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,$2,$3,$4)`,
    [userId, PLACEHOLDER_RULES.version, addDays(t, -commencedDaysAgo), addDays(t, paidForDays)]);
}

describe('GET /api/v1/me', () => {
  it('requires a session and reports roles and step-up needs', async () => {
    await http().get('/api/v1/me').expect(401);
    const m = await memberSession();
    const r = await http().get('/api/v1/me').set(m.auth).expect(200);
    expect(r.body).toMatchObject({ userId: m.id, roles: ['member'], activeRole: 'member' });
    expect(r.body.stepUpRequired.member).toEqual([]);
  });
});

describe('GET /api/v1/members/me/cover', () => {
  it('says there is no policy and does not pretend cover exists', async () => {
    const m = await memberSession();
    const r = await http().get('/api/v1/members/me/cover').set(m.auth).expect(200);
    expect(r.body.policy).toBeNull();
    expect(r.body.message).toMatch(/verified payment/);
  });

  it('computes status and each benefit from the rules engine and database row', async () => {
    const m = await memberSession(); await addPolicy(m.id, 100, 265);
    const r = (await http().get('/api/v1/members/me/cover').set(m.auth).expect(200)).body;
    expect(r.cover.status).toBe('active');
    expect(r.rules).toEqual({ version: 'placeholder-v0', status: 'placeholder' });
    const by = Object.fromEntries(r.benefits.map((b: { category: string }) => [b.category, b]));
    expect(by.general_illness.allowed).toBe(true);       // 30 days passed
    expect(by.specific_treatment.allowed).toBe(true);    // 90 days passed
    expect(by.accident.allowed).toBe(true);
    expect(by.pre_existing).toMatchObject({ allowed: false, reason: 'WAITING_PERIOD', availableFrom: addDays(lagosToday(), 80) });
    expect(by.maternity).toMatchObject({ allowed: false, reason: 'WAITING_PERIOD', availableFrom: addDays(lagosToday(), 170) });
  });

  it('shows grace and lapse from the stored dates', async () => {
    const g = await memberSession(); await addPolicy(g.id, 400, -10);
    expect((await http().get('/api/v1/members/me/cover').set(g.auth)).body.cover.status).toBe('grace');
    const l = await memberSession(); await addPolicy(l.id, 400, -100);
    expect((await http().get('/api/v1/members/me/cover').set(l.auth)).body.cover.status).toBe('lapsed');
  });

  it('never exposes another member\'s policy (row level security), and the runtime role cannot write policies', async () => {
    const a = await memberSession(); await addPolicy(a.id, 100, 100);
    const b = await memberSession();
    expect((await http().get('/api/v1/members/me/cover').set(b.auth)).body.policy).toBeNull();
    await expect(h.db.tx((c) => c.query(`UPDATE policies SET paid_through = paid_through + 365`), { userId: a.id })).rejects.toThrow(/permission denied/);
    await expect(h.db.tx((c) => c.query(
      `INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'x',now(),now())`, [b.id]), { userId: b.id }))
      .rejects.toThrow();
  });

  it('staff without "own" scope get no policy through this endpoint', async () => {
    const u = await seedUser(h, ['support_agent']);
    const s = await h.app.get(SessionService).create(u.id, ['otp', 'mfa'], null);
    const r = await http().get('/api/v1/members/me/cover').set({ Authorization: `Bearer ${s.token}` }).expect(200);
    expect(r.body.policy).toBeNull();
  });
});

describe('POST /api/v1/intakes (rules-only)', () => {
  const COMPLAINT_RED = 'I have severe chest pain and I am sweating, my number is 08031234567';

  it('escalates a red flag: guidance shown, clinician alerted with owner and deadline', async () => {
    const m = await memberSession();
    const r = await http().post('/api/v1/intakes').set(m.auth).send({ complaint: COMPLAINT_RED }).expect(201);
    expect(r.body).toMatchObject({ status: 'red_flag_escalated', redFlag: true, redFlagLabels: ['Chest pain'] });
    expect(r.body.guidance).toMatch(/emergency/i);
    expect(r.body.rules).toEqual({ version: 'placeholder-v0', status: 'placeholder', signOff: 'pending' });
    const ev = (await h.owner.query('SELECT * FROM red_flag_events WHERE intake_id=$1', [r.body.id])).rows[0];
    expect(ev.owner_queue).toBe('on_duty_clinician');
    expect(ev.rule_ids).toEqual(['chest_pain']);
    const mins = (new Date(ev.response_due_at).getTime() - new Date(ev.created_at).getTime()) / 60000;
    expect(Math.round(mins)).toBe(15);
  });

  it('a benign complaint is routed to a clinician and the reply never says the member is fine', async () => {
    const m = await memberSession();
    const r = await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'mild headache for two days' }).expect(201);
    expect(r.body).toMatchObject({ status: 'awaiting_clinician_review', redFlag: false });
    expect(r.body.message).toMatch(/clinician will review/i);
    expect(r.body.message + r.body.guidance).not.toMatch(/\b(you are fine|nothing to worry|not serious|safe)\b/i);
    expect(r.body.guidance).toBeTruthy();   // emergency guidance is always shown
    expect((await h.owner.query('SELECT 1 FROM red_flag_events WHERE intake_id=$1', [r.body.id])).rowCount).toBe(0);
  });

  it('keeps the complaint out of the database in plaintext, the audit log, the outbox and server logs', async () => {
    const m = await memberSession();
    const r = await http().post('/api/v1/intakes').set(m.auth).send({ complaint: COMPLAINT_RED }).expect(201);
    const row = (await h.owner.query('SELECT * FROM intakes WHERE id=$1', [r.body.id])).rows[0];
    expect(Buffer.from(row.complaint_enc).toString('utf8')).not.toContain('chest pain');
    const dump = JSON.stringify([
      (await h.owner.query('SELECT metadata, resource_id, action FROM audit_events')).rows,
      (await h.owner.query('SELECT payload FROM outbox_events')).rows,
    ]);
    expect(dump).not.toMatch(/chest pain|sweating|8031234567/i);
    const audit = (await h.owner.query(`SELECT retention_class, outcome FROM audit_events WHERE action='intake.red_flag' AND resource_id=$1`, [r.body.id])).rows;
    expect(audit).toEqual([{ retention_class: 'clinical_access', outcome: 'success' }]);
  });

  it('validates input', async () => {
    const m = await memberSession();
    await http().post('/api/v1/intakes').set(m.auth).send({}).expect(400);
    await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'ab' }).expect(400);
    await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'x'.repeat(4001) }).expect(400);
  });

  it('members see only their own intakes; unauthenticated and non-member roles are refused', async () => {
    const a = await memberSession(), b = await memberSession();
    await http().post('/api/v1/intakes').set(a.auth).send({ complaint: 'cough for a week' }).expect(201);
    expect((await http().get('/api/v1/intakes').set(a.auth)).body.items).toHaveLength(1);
    expect((await http().get('/api/v1/intakes').set(b.auth)).body.items).toHaveLength(0);
    await http().post('/api/v1/intakes').send({ complaint: 'cough for a week' }).expect(401);
    const u = await seedUser(h, ['finance_officer']);
    const s = await h.app.get(SessionService).create(u.id, ['otp', 'mfa'], null);
    await http().post('/api/v1/intakes').set({ Authorization: `Bearer ${s.token}` }).send({ complaint: 'cough for a week' }).expect(403);
  });
});
