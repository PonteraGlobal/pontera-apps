import request from 'supertest';
import { Harness, FakeChannel, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { OutboxWorker } from '../src/workers/outbox.worker';
import { TEMPLATES } from '../src/notify/templates';

let h: Harness; const ch = new FakeChannel('sms', true);
beforeAll(async () => { h = await bootApp({ channels: [ch] }); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());
const pump = async () => { for (let i = 0; i < 40; i++) { const r = await h.app.get(OutboxWorker).runOnce(100); if (r.claimed === 0) break; } };

async function as(roles: string[], consent = true) {
  const u = await seedUser(h, roles, undefined, consent);
  const s = await h.app.get(SessionService).create(u.id, ['otp', 'mfa'], null);
  const auth = { Authorization: `Bearer ${s.token}` };
  if (roles.length === 1 && roles[0] !== 'member') await http().post('/api/v1/auth/role/switch').set(auth).send({ role: roles[0] });
  return { id: u.id, auth };
}
const say = (m: { auth: Record<string, string> }, purpose: string, granted: boolean) => http().put(`/api/v1/members/me/consents/${purpose}`).set(m.auth).send({ granted }).expect(204);

describe('consent is enforced', () => {
  it('a member cannot describe a health problem until they agree to care, and withdrawing stops new ones', async () => {
    const m = await as(['member'], false);
    const r = await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'mild headache for two days' }).expect(403);
    expect(r.body).toMatchObject({ code: 'consent_required', purpose: 'care_delivery' });
    expect((await h.owner.query('SELECT 1 FROM intakes WHERE member_user_id=$1', [m.id])).rowCount).toBe(0);   // nothing was stored
    await say(m, 'care_delivery', true);
    await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'mild headache for two days' }).expect(201);
    await say(m, 'care_delivery', false);
    await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'mild headache again' }).expect(403);
    await say(m, 'contact_sms', true);                                     // agreeing to something else does not unlock care
    await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'mild headache again' }).expect(403);
  });

  async function consultation(m: { id: string; auth: Record<string, string> }) {
    await h.owner.query(`INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'placeholder-v0', current_date - 400, current_date + 200) ON CONFLICT DO NOTHING`, [m.id]);
    const intake = (await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'mild headache for two days' }).expect(201)).body.id;
    const phys = await as(['physician']);
    const con = (await http().post('/api/v1/clinical/consultations').set(phys.auth).send({ intakeId: intake }).expect(201)).body.id;
    return { phys, con };
  }

  it('texts a member only while they have said yes to texts, and records a skip otherwise; staff are unaffected', async () => {
    const yes = await as(['member']), no = await as(['member']);
    await say(no, 'contact_sms', false);
    const a = await consultation(yes), b = await consultation(no);
    await http().post(`/api/v1/clinical/consultations/${a.con}/session`).set(a.phys.auth).send({}).expect(200);
    await http().post(`/api/v1/clinical/consultations/${b.con}/session`).set(b.phys.auth).send({}).expect(200);
    await pump();
    expect(ch.to(yes.id).map((x) => x.text)).toContain(TEMPLATES.call_open_member);
    expect(ch.to(no.id)).toHaveLength(0);
    const rows = (await h.owner.query(`SELECT status, channel FROM notifications WHERE user_id=$1`, [no.id])).rows;
    expect(rows).toEqual([{ status: 'skipped_no_consent', channel: 'none' }]);
    await pump(); expect((await h.owner.query(`SELECT 1 FROM notifications WHERE user_id=$1`, [no.id])).rowCount).toBe(1);   // a retry does not pile up rows
  });

  it('a withdrawal takes effect straight away, and a new yes restores messages for later events', async () => {
    const m = await as(['member']);
    const a = await consultation(m);
    await say(m, 'contact_sms', false);
    await http().post(`/api/v1/clinical/consultations/${a.con}/session`).set(a.phys.auth).send({}).expect(200);
    await pump();
    expect(ch.to(m.id)).toHaveLength(0);
    await say(m, 'contact_sms', true);
    const b = await consultation(m);
    await http().post(`/api/v1/clinical/consultations/${b.con}/session`).set(b.phys.auth).send({}).expect(200);
    await pump();
    expect(ch.to(m.id).map((x) => x.text)).toEqual([TEMPLATES.call_open_member]);
  });

  it('keeps the consent decision private to the database function: a member cannot read someone else\'s', async () => {
    const a = await as(['member']), b = await as(['member']);
    expect((await h.db.query(`SELECT user_id FROM consent_granted_among(ARRAY[$1::uuid], 'contact_sms')`, [a.id])).length).toBe(1);   // the relay can ask
    const seen = await h.db.tx((c) => c.query('SELECT 1 FROM consent_records WHERE subject_user_id=$1', [a.id]), { userId: b.id });
    expect(seen.rowCount).toBe(0);
  });
});
