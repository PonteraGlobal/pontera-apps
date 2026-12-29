import request from 'supertest';
import { Harness, FakeChannel, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { OutboxWorker } from '../src/workers/outbox.worker';

let h: Harness; const ch = new FakeChannel('sms', true);
beforeAll(async () => { h = await bootApp({ channels: [ch] }); await h.owner.query('UPDATE duty_shifts SET ended_early_at = now() WHERE ended_early_at IS NULL'); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());
const pump = async () => { for (let i = 0; i < 40; i++) { const r = await h.app.get(OutboxWorker).runOnce(100); if (r.claimed === 0) break; } };

async function as(roles: string[]) {
  const u = await seedUser(h, roles);
  const s = await h.app.get(SessionService).create(u.id, ['otp', 'mfa'], null);
  const auth = { Authorization: `Bearer ${s.token}` };
  if (roles.length === 1 && roles[0] !== 'member') await http().post('/api/v1/auth/role/switch').set(auth).send({ role: roles[0] });
  return { id: u.id, auth };
}
/** A member raises a red flag; returns once the relay has paged. */
async function redFlag() {
  const m = await as(['member']);
  await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'crushing chest pain and cannot breathe' }).expect(201);
  await pump();
}
const reached = (...ids: string[]) => ids.filter((id) => ch.to(id).length > 0);

describe('duty roster', () => {
  it('pages everyone with the role when nobody is on duty, only those on duty when someone is, and everyone again when they finish', async () => {
    const a = await as(['triage_nurse']), b = await as(['triage_nurse']), c = await as(['triage_nurse']);
    await redFlag();
    expect(reached(a.id, b.id, c.id)).toEqual([a.id, b.id, c.id]);                 // nobody on duty: fail safe, nobody is missed

    ch.sent.length = 0;
    expect((await http().post('/api/v1/clinical/duty/start').set(b.auth).send({ hours: 8 }).expect(200)).body.onDuty).toBe(true);
    await redFlag();
    expect(reached(a.id, b.id, c.id)).toEqual([b.id]);                              // only the one on duty

    ch.sent.length = 0;
    await http().post('/api/v1/clinical/duty/end').set(b.auth).expect(200);
    await redFlag();
    expect(reached(a.id, b.id, c.id)).toEqual([a.id, b.id, c.id]);                  // back to everyone

    ch.sent.length = 0;                                                             // a shift that has run out no longer counts
    await http().post('/api/v1/clinical/duty/start').set(a.auth).send({ hours: 1 }).expect(200);
    await h.owner.query(`UPDATE duty_shifts SET starts_at = now() - interval '3 hours', ends_at = now() - interval '2 hours' WHERE user_id=$1`, [a.id]);
    await redFlag();
    expect(reached(a.id, b.id, c.id)).toEqual([a.id, b.id, c.id]);
  });

  it('starting a new shift replaces the old one; status is private to the person; hours are checked', async () => {
    const n = await as(['triage_nurse']);
    expect((await http().get('/api/v1/clinical/duty/me').set(n.auth).expect(200)).body).toEqual({ onDuty: false, until: null, upcoming: [] });
    await http().post('/api/v1/clinical/duty/start').set(n.auth).send({ hours: 4 }).expect(200);
    await http().post('/api/v1/clinical/duty/start').set(n.auth).send({ hours: 6 }).expect(200);
    expect((await h.owner.query(`SELECT count(*)::int n FROM duty_shifts WHERE user_id=$1 AND ended_early_at IS NULL`, [n.id])).rows[0].n).toBe(1);
    expect((await http().get('/api/v1/clinical/duty/me').set(n.auth).expect(200)).body.onDuty).toBe(true);
    for (const hours of [0, 25, 1.5, 'x']) await http().post('/api/v1/clinical/duty/start').set(n.auth).send({ hours }).expect(400);
    await expect(h.owner.query(`INSERT INTO duty_shifts(user_id, role, ends_at) VALUES ($1,'triage_nurse', now() + interval '30 hours')`, [n.id])).rejects.toThrow();
    const other = await as(['triage_nurse']);
    expect((await http().get('/api/v1/clinical/duty/me').set(other.auth).expect(200)).body.onDuty).toBe(false);
    const trail = (await h.owner.query(`SELECT action FROM audit_events WHERE actor_user_id=$1 AND action LIKE 'duty.%'`, [n.id])).rows.map((x) => x.action);
    expect(trail).toEqual(['duty.started', 'duty.started']);
  });

  it('only triage nurses and physicians can set duty; only the Medical Director sees the roster, masked', async () => {
    const phys = await as(['physician']), nurse = await as(['triage_nurse']), md = await as(['medical_director']);
    await http().post('/api/v1/clinical/duty/start').set(phys.auth).send({ hours: 2 }).expect(200);
    await http().post('/api/v1/clinical/duty/start').set(nurse.auth).send({ hours: 2 }).expect(200);
    for (const who of [await as(['member']), await as(['pharmacy']), md, await as(['operations_manager'])])
      await http().post('/api/v1/clinical/duty/start').set(who.auth).send({ hours: 2 }).expect(403);
    await http().post('/api/v1/clinical/duty/start').send({ hours: 2 }).expect(401);
    await http().get('/api/v1/clinical/duty/roster').set(nurse.auth).expect(403);
    await http().get('/api/v1/clinical/duty/roster').set(phys.auth).expect(403);
    const r = (await http().get('/api/v1/clinical/duty/roster').set(md.auth).expect(200)).body;
    expect(r.items.map((i: { role: string }) => i.role)).toEqual(expect.arrayContaining(['physician', 'triage_nurse']));
    expect(r.uncovered).toEqual([]);
    for (const i of r.items) expect(i.phone).toMatch(/^•••• \d{4}$/);
    expect(JSON.stringify(r)).not.toMatch(/\+234|0803|0801/);
    // someone cannot put another person on duty, even by writing the row
    await expect(h.db.tx((c) => c.query(`INSERT INTO duty_shifts(user_id, role, ends_at) VALUES ($1,'triage_nurse', now() + interval '1 hour')`, [nurse.id]), { userId: phys.id })).rejects.toThrow();
  });
});

describe('planned shifts', () => {
  it('plans a shift ahead without ending the current one, refuses overlaps and far-off dates, and can cancel it', async () => {
    const n = await as(['triage_nurse']);
    await http().post('/api/v1/clinical/duty/start').set(n.auth).send({ hours: 2 }).expect(200);
    const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const planned = (await http().post('/api/v1/clinical/duty/start').set(n.auth).send({ hours: 4, startsAt: at(24) }).expect(200)).body;
    expect(planned).toMatchObject({ planned: true });
    const me = (await http().get('/api/v1/clinical/duty/me').set(n.auth).expect(200)).body;
    expect(me.onDuty).toBe(true);                              // today's shift is untouched
    expect(me.upcoming).toHaveLength(1);
    await http().post('/api/v1/clinical/duty/start').set(n.auth).send({ hours: 4, startsAt: at(26) }).expect(400);      // overlaps
    await http().post('/api/v1/clinical/duty/start').set(n.auth).send({ hours: 4, startsAt: at(24 * 30) }).expect(400); // too far ahead
    await http().post('/api/v1/clinical/duty/end').set(n.auth).expect(200);                                            // ending now keeps the plan
    expect((await http().get('/api/v1/clinical/duty/me').set(n.auth).expect(200)).body).toMatchObject({ onDuty: false, upcoming: [{ id: planned.id }] });
    await http().post('/api/v1/clinical/duty/cancel-planned').set(n.auth).send({ id: planned.id }).expect(200);
    expect((await http().get('/api/v1/clinical/duty/me').set(n.auth).expect(200)).body.upcoming).toHaveLength(0);
    await http().post('/api/v1/clinical/duty/cancel-planned').set(n.auth).send({ id: planned.id }).expect(400);
  });
});
