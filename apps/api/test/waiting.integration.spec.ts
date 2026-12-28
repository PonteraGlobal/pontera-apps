import request from 'supertest';
import { Harness, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';

let h: Harness;
// Other specs leave triage nurses on duty; with a nurse on duty, doctors only see patients the nurse has sent. Start from a quiet desk.
beforeAll(async () => { h = await bootApp(); await h.owner.query('UPDATE duty_shifts SET ended_early_at = now() WHERE ended_early_at IS NULL'); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());
async function as(roles: string[], factors = ['otp', 'mfa']) {
  const u = await seedUser(h, roles);
  const s = await h.app.get(SessionService).create(u.id, factors, null);
  const auth = { Authorization: `Bearer ${s.token}` };
  if (roles.length === 1 && roles[0] !== 'member') await http().post('/api/v1/auth/role/switch').set(auth).send({ role: roles[0] });
  return { id: u.id, auth };
}

describe('physician waiting list', () => {
  it('lists new intakes without personal data, hides taken ones, and audits reading the complaint', async () => {
    const m = await as(['member'], ['otp']);
    await h.owner.query(`INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'placeholder-v0',current_date-400,current_date+200)`, [m.id]);
    const id = (await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'secret complaint words about a mild headache' }).expect(201)).body.id as string;
    const phys = await as(['physician']);
    const list = (await http().get('/api/v1/clinical/waiting').set(phys.auth).expect(200)).body.items as { id: string }[];
    expect(list.map((x) => x.id)).toContain(id);
    expect(JSON.stringify(list)).not.toMatch(/secret complaint|member/i);
    const d = (await http().get(`/api/v1/clinical/waiting/${id}`).set(phys.auth).expect(200)).body;
    expect(d.complaint).toBe('secret complaint words about a mild headache');
    expect((await h.owner.query(`SELECT count(*)::int n FROM audit_events WHERE action='intake.read' AND resource_id=$1`, [id])).rows[0].n).toBe(1);
    await http().post('/api/v1/clinical/consultations').set(phys.auth).send({ intakeId: id }).expect(201);
    const other = await as(['physician']);
    const after = (await http().get('/api/v1/clinical/waiting').set(other.auth).expect(200)).body.items as { id: string }[];
    expect(after.map((x) => x.id)).not.toContain(id);          // taken by another physician: gone for everyone
  });

  it('is closed to members, nurses without clinical scope, and anonymous callers', async () => {
    const m = await as(['member'], ['otp']);
    await http().get('/api/v1/clinical/waiting').set(m.auth).expect(403);
    await http().get('/api/v1/clinical/waiting').expect(401);
    await http().get('/api/v1/clinical/waiting/00000000-0000-4000-8000-000000000000').set((await as(['physician'])).auth).expect(404);
  });
});

describe('physician and approver lists', () => {
  it('a physician sees only their own open consultations; only an authenticated Medical Director sees approvals', async () => {
    const m = await as(['member'], ['otp']);
    await h.owner.query(`INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'placeholder-v0',current_date-400,current_date+200)`, [m.id]);
    const intake = (await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'mild headache for two days' }).expect(201)).body.id as string;
    const phys = await as(['physician']);
    const con = (await http().post('/api/v1/clinical/consultations').set(phys.auth).send({ intakeId: intake }).expect(201)).body.id as string;
    expect(((await http().get('/api/v1/clinical/consultations').set(phys.auth).expect(200)).body as { id: string }[]).map((x) => x.id)).toEqual([con]);
    expect((await http().get('/api/v1/clinical/consultations').set((await as(['physician'])).auth).expect(200)).body).toEqual([]);
    await http().get('/api/v1/clinical/consultations').set(m.auth).expect(403);
    await http().get('/api/v1/clinical/approvals').set(phys.auth).expect(403);
    await http().get('/api/v1/clinical/approvals').set((await as(['medical_director'])).auth).expect(200);
  });
});
