import request from 'supertest';
import { Harness, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';

let h: Harness;
beforeAll(async () => { h = await bootApp(); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());

async function as(role: string, factors = ['otp', 'mfa']) {
  const u = await seedUser(h, [role]);
  const s = await h.app.get(SessionService).create(u.id, factors, null);
  return { ...u, auth: { Authorization: `Bearer ${s.token}` } };
}
const COMPLAINT = 'sudden chest pain and sweating, call me on 08031234567';
async function raiseFlag() {
  const m = await as('member', ['otp']);
  const r = await http().post('/api/v1/intakes').set(m.auth).send({ complaint: COMPLAINT }).expect(201);
  const ev = (await h.owner.query('SELECT id FROM red_flag_events WHERE intake_id=$1', [r.body.id])).rows[0].id as string;
  return { member: m, intakeId: r.body.id as string, eventId: ev };
}

describe('red-flag queue', () => {
  it('a nurse sees open events with labels and deadlines, without the complaint text', async () => {
    const { eventId } = await raiseFlag();
    const n = await as('triage_nurse');
    const r = await http().get('/api/v1/clinical/red-flags').set(n.auth).expect(200);
    const item = r.body.items.find((x: { id: string }) => x.id === eventId);
    expect(item).toMatchObject({ labels: ['Chest pain'], owner_queue: 'on_duty_clinician', overdue: false, acknowledged_at: null });
    expect(JSON.stringify(r.body)).not.toMatch(/chest pain and sweating|8031234567/);
    expect(r.body.rules).toEqual({ version: 'placeholder-v0', status: 'placeholder' });
  });

  it('opening a case shows the member\'s words and writes a clinical-retention audit event', async () => {
    const { eventId } = await raiseFlag();
    const n = await as('triage_nurse');
    const r = await http().get(`/api/v1/clinical/red-flags/${eventId}`).set(n.auth).expect(200);
    expect(r.body.complaint).toBe(COMPLAINT);
    const a = (await h.owner.query(`SELECT retention_class, actor_role FROM audit_events WHERE action='redflag.read' AND resource_id=$1 AND actor_user_id=$2`, [eventId, n.id])).rows;
    expect(a).toEqual([{ retention_class: 'clinical_access', actor_role: 'triage_nurse' }]);
  });

  it('acknowledge records who and when; a second acknowledge is refused; the audit event is written', async () => {
    const { eventId } = await raiseFlag();
    const n = await as('triage_nurse'), n2 = await as('triage_nurse');
    const ok = await http().post(`/api/v1/clinical/red-flags/${eventId}/acknowledge`).set(n.auth).expect(200);
    expect(ok.body.late).toBe(false);
    await http().post(`/api/v1/clinical/red-flags/${eventId}/acknowledge`).set(n2.auth).expect(409);
    const row = (await h.owner.query('SELECT acknowledged_by FROM red_flag_events WHERE id=$1', [eventId])).rows[0];
    expect(row.acknowledged_by).toBe(n.id);
    expect((await h.owner.query(`SELECT 1 FROM audit_events WHERE action='redflag.acknowledged' AND resource_id=$1`, [eventId])).rowCount).toBe(1);
  });

  it('flags overdue events and records a late acknowledgement', async () => {
    const { eventId } = await raiseFlag();
    await h.owner.query(`UPDATE red_flag_events SET response_due_at = now() - interval '5 minutes' WHERE id=$1`, [eventId]);
    const n = await as('triage_nurse');
    const list = (await http().get('/api/v1/clinical/red-flags').set(n.auth)).body.items;
    expect(list.find((x: { id: string }) => x.id === eventId).overdue).toBe(true);
    expect(list[0].overdue || list[0].acknowledged_at === null).toBe(true); // open items sort first
    const ack = await http().post(`/api/v1/clinical/red-flags/${eventId}/acknowledge`).set(n.auth).expect(200);
    expect(ack.body.late).toBe(true);
  });

  it('physicians and the Medical Director can read but not acknowledge', async () => {
    const { eventId } = await raiseFlag();
    const doc = await as('physician'), md = await as('medical_director');
    await http().get(`/api/v1/clinical/red-flags/${eventId}`).set(doc.auth).expect(200);
    await http().get('/api/v1/clinical/red-flags').set(md.auth).expect(200);
    await http().post(`/api/v1/clinical/red-flags/${eventId}/acknowledge`).set(doc.auth).expect(403);
    await http().post(`/api/v1/clinical/red-flags/${eventId}/acknowledge`).set(md.auth).expect(403);
  });

  it('everyone else is refused: members (even the owner), finance, executive, system admin, support', async () => {
    const { member, eventId } = await raiseFlag();
    for (const who of [member, await as('finance_officer'), await as('executive'), await as('support_agent'), await as('operations_manager')]) {
      await http().get('/api/v1/clinical/red-flags').set(who.auth).expect(403);
      await http().get(`/api/v1/clinical/red-flags/${eventId}`).set(who.auth).expect(403);
      await http().post(`/api/v1/clinical/red-flags/${eventId}/acknowledge`).set(who.auth).expect(403);
    }
    const admin = await as('system_admin', ['otp', 'mfa', 'hardware_key']);
    await http().get('/api/v1/clinical/red-flags').set(admin.auth).expect(403);
  });

  it('requires MFA: a nurse with only a phone code gets step_up_required', async () => {
    const n = await as('triage_nurse', ['otp']);
    const r = await http().get('/api/v1/clinical/red-flags').set(n.auth).expect(403);
    expect(r.body).toMatchObject({ error: 'step_up_required', missing: ['mfa'] });
    await http().get('/api/v1/clinical/red-flags').expect(401);
  });

  it('validates the id and returns 404 for unknown events', async () => {
    const n = await as('triage_nurse');
    await http().get('/api/v1/clinical/red-flags/not-a-uuid').set(n.auth).expect(400);
    await http().get('/api/v1/clinical/red-flags/00000000-0000-4000-8000-000000000000').set(n.auth).expect(404);
  });
});

describe('database-level enforcement (API bypassed)', () => {
  it('a user with no clinical role reads nothing from intakes or red_flag_events, even by direct query', async () => {
    await raiseFlag();
    const finance = await seedUser(h, ['finance_officer']);
    expect((await h.db.tx((c) => c.query('SELECT * FROM intakes'), { userId: finance.id })).rows).toHaveLength(0);
    expect((await h.db.tx((c) => c.query('SELECT * FROM red_flag_events'), { userId: finance.id })).rows).toHaveLength(0);
  });

  it('a nurse whose role is revoked loses access immediately, at the database', async () => {
    const { eventId } = await raiseFlag();
    const n = await seedUser(h, ['triage_nurse']);
    expect((await h.db.tx((c) => c.query('SELECT id FROM red_flag_events WHERE id=$1', [eventId]), { userId: n.id })).rows).toHaveLength(1);
    await h.owner.query(`UPDATE role_assignments SET revoked_at = now() WHERE user_id=$1`, [n.id]);
    expect((await h.db.tx((c) => c.query('SELECT id FROM red_flag_events WHERE id=$1', [eventId]), { userId: n.id })).rows).toHaveLength(0);
  });

  it('only a triage nurse can acknowledge at the database; a physician update changes nothing', async () => {
    const { eventId } = await raiseFlag();
    const doc = await seedUser(h, ['physician']);
    const r = await h.db.tx((c) => c.query(`UPDATE red_flag_events SET acknowledged_by=$2, acknowledged_at=now() WHERE id=$1`, [eventId, doc.id]), { userId: doc.id });
    expect(r.rowCount).toBe(0);
  });

  it('the runtime role can change only the acknowledgement columns, and members cannot raise events for others\' intakes', async () => {
    const { eventId } = await raiseFlag();
    const n = await seedUser(h, ['triage_nurse']);
    await expect(h.db.tx((c) => c.query(`UPDATE red_flag_events SET response_due_at = now() + interval '1 year' WHERE id=$1`, [eventId]), { userId: n.id }))
      .rejects.toThrow(/permission denied/);
    const other = await raiseFlag(); const stranger = await seedUser(h, ['member']);
    await expect(h.db.tx((c) => c.query(`INSERT INTO red_flag_events(intake_id, rule_ids, response_due_at) VALUES ($1,'{chest_pain}', now())`, [other.intakeId]), { userId: stranger.id }))
      .rejects.toThrow(/row-level security/);
  });
});
