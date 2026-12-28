import request from 'supertest';
import { addDays } from '@pontera/shared';
import { Harness, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { lagosToday } from '../src/members/members.controller';

let h: Harness;
// Other specs leave staff on duty. These tests count the queue, so start from an empty desk.
beforeAll(async () => { h = await bootApp(); await h.owner.query('UPDATE duty_shifts SET ended_early_at = now() WHERE ended_early_at IS NULL'); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());
type Who = { id: string; phone: string; auth: Record<string, string> };
async function as(roles: string[], opts: { factors?: string[]; licensed?: boolean } = {}): Promise<Who> {
  const u = await seedUser(h, roles, undefined, true, opts.licensed ?? true);
  const s = await h.app.get(SessionService).create(u.id, opts.factors ?? ['otp', 'mfa'], null);
  const auth = { Authorization: `Bearer ${s.token}` };
  if (roles.length === 1 && roles[0] !== 'member') await http().post('/api/v1/auth/role/switch').set(auth).send({ role: roles[0] });
  return { ...u, auth };
}
const member = () => as(['member'], { factors: ['otp'] });
const intake = async (m: Who, text = 'mild headache for two days') => (await http().post('/api/v1/intakes').set(m.auth).send({ complaint: text }).expect(201)).body.id as string;
const onDuty = (w: Who) => http().post('/api/v1/clinical/duty/start').set(w.auth).send({ hours: 4 });

describe('first-time registration', () => {
  const reg = { fullName: 'Adebayo Ogunleye', dateOfBirth: '1988-03-04', sex: 'male', state: 'Osun', town: 'Osogbo', occupation: 'Bus driver', association: 'NURTW' };

  it('stores the details (name encrypted, none of it in the audit trail) and reports the member as registered', async () => {
    const m = await member();
    expect((await http().get('/api/v1/members/me/profile').set(m.auth).expect(200)).body.registered).toBe(false);
    await http().put('/api/v1/members/me/profile').set(m.auth).send({ registration: reg, contribution: { interval: 'weekly', amountKobo: 50000 } }).expect(200);
    const got = (await http().get('/api/v1/members/me/profile').set(m.auth).expect(200)).body;
    expect(got).toMatchObject({ registered: true, dateOfBirth: '1988-03-04', registration: { fullName: 'Adebayo Ogunleye', state: 'Osun', town: 'Osogbo', association: 'NURTW' }, contribution: { interval: 'weekly', amountKobo: 50000 } });
    const raw = (await h.owner.query('SELECT full_name_enc FROM member_profiles WHERE user_id=$1', [m.id])).rows[0].full_name_enc as Buffer;
    expect(raw.toString('utf8')).not.toContain('Ogunleye');
    const audit = JSON.stringify((await h.owner.query(`SELECT metadata FROM audit_events WHERE actor_user_id=$1`, [m.id])).rows);
    expect(audit).not.toMatch(/Ogunleye|Osogbo|Bus driver/);
    expect((await h.owner.query(`SELECT 1 FROM audit_events WHERE action='member.registered' AND actor_user_id=$1`, [m.id])).rowCount).toBe(1);
  });

  it('refuses a state or group that is not on the list, a future birth date, and a contribution outside the limits', async () => {
    const m = await member();
    for (const bad of [{ ...reg, state: 'Atlantis' }, { ...reg, association: 'Secret club' }, { ...reg, dateOfBirth: '2999-01-01' }, { ...reg, fullName: 'x' }])
      await http().put('/api/v1/members/me/profile').set(m.auth).send({ registration: bad }).expect(400);
    for (const amountKobo of [1, 99_999_999]) await http().put('/api/v1/members/me/profile').set(m.auth).send({ contribution: { interval: 'daily', amountKobo } }).expect(400);
    await http().put('/api/v1/members/me/profile').set(m.auth).send({ contribution: { interval: 'hourly', amountKobo: 50000 } }).expect(400);
  });

  it('serves the lists the form needs: all 36 states and the capital territory, and the trade groups', async () => {
    const m = await member();
    const r = (await http().get('/api/v1/members/me/reference').set(m.auth).expect(200)).body;
    expect(r.states).toHaveLength(37);
    expect(r.states.map((s: { name: string }) => s.name)).toEqual(expect.arrayContaining(['Osun', 'Kano', 'Lagos', 'Federal Capital Territory']));
    expect(r.associations).toEqual(expect.arrayContaining(['NURTW', 'RTEAN', 'NUTGTWN']));
    expect(new Set(r.associations).size).toBe(r.associations.length);                  // no duplicates
  });
});

describe('flexible contribution', () => {
  it('lets a member pay any amount within the limits and buys cover in proportion', async () => {
    const m = await member();
    await http().post('/api/v1/payments').set(m.auth).send({ planCode: 'placeholder-monthly', amountKobo: 500 }).expect(400);          // below the minimum
    await http().post('/api/v1/payments').set(m.auth).send({ planCode: 'placeholder-monthly', amountKobo: 999_999_999 }).expect(400);   // above the maximum
    const p = (await http().post('/api/v1/payments').set(m.auth).send({ planCode: 'placeholder-monthly', amountKobo: 50000 }).expect(201)).body;
    expect(p.amountKobo).toBe(50000);
    expect(p.coverDays).toBe(15);                                                      // N500 at N1,000 per 30 days
    await http().post(`/api/v1/payments/${p.reference}/mock-complete`).set(m.auth).expect(200);
    const pol = (await h.owner.query(`SELECT to_char(paid_through,'YYYY-MM-DD') p FROM policies WHERE member_user_id=$1`, [m.id])).rows[0].p as string;
    expect(pol).toBe(addDays(lagosToday(), 15));
    const again = (await http().post('/api/v1/payments').set(m.auth).send({ planCode: 'placeholder-monthly', amountKobo: 25000 }).expect(201)).body;
    await http().post(`/api/v1/payments/${again.reference}/mock-complete`).set(m.auth).expect(200);
    expect((await h.owner.query(`SELECT to_char(paid_through,'YYYY-MM-DD') p FROM policies WHERE member_user_id=$1`, [m.id])).rows[0].p).toBe(addDays(lagosToday(), 15 + 7));   // renewal adds to the end of the paid period
  });

  it('still takes the plain plan price when no amount is given', async () => {
    const m = await member();
    const p = (await http().post('/api/v1/payments').set(m.auth).send({ planCode: 'placeholder-monthly' }).expect(201)).body;
    expect(p).toMatchObject({ amountKobo: 100000, coverDays: 30 });
  });
});

describe('practising licences', () => {
  it('a doctor without a verified, in-date licence cannot go on duty; submitting, verifying and expiry work as set out', async () => {
    const doc = await as(['physician'], { licensed: false });
    const md = await as(['medical_director']);
    expect((await onDuty(doc).expect(403)).body.reason).toBe('LICENCE_REQUIRED');
    const bad = { licenceNo: 'MDCN-123456', issuedOn: addDays(lagosToday(), -30), expiresOn: addDays(lagosToday(), 335) };
    await http().post('/api/v1/clinical/licence').set(doc.auth).send({ ...bad, expiresOn: addDays(lagosToday(), -1) }).expect(400);     // already expired
    await http().post('/api/v1/clinical/licence').set(doc.auth).send({ ...bad, expiresOn: addDays(lagosToday(), 900) }).expect(400);    // dates cover far more than a year
    const sub = (await http().post('/api/v1/clinical/licence').set(doc.auth).send(bad).expect(201)).body;
    expect(sub.status).toBe('pending');
    await onDuty(doc).expect(403);                                                                                                         // pending is not enough
    const mine = (await http().get('/api/v1/clinical/licence/me').set(doc.auth).expect(200)).body;
    expect(mine.items[0].number).toBe('••••3456');                                                                                         // only the last four characters come back
    expect(mine.practising).toBe(false);
    await http().post(`/api/v1/clinical/licence/${sub.id}/decision`).set(doc.auth).send({ decision: 'verified' }).expect(403);            // a doctor cannot verify
    const queue = (await http().get('/api/v1/clinical/licence/review').set(md.auth).expect(200)).body.items as { id: string; status: string }[];
    expect(queue.find((x) => x.id === sub.id)?.status).toBe('pending');
    await http().post(`/api/v1/clinical/licence/${sub.id}/decision`).set(md.auth).send({ decision: 'rejected' }).expect(400);              // a reason is needed
    await http().post(`/api/v1/clinical/licence/${sub.id}/decision`).set(md.auth).send({ decision: 'verified' }).expect(200);
    await onDuty(doc).expect(200);
    expect((await http().get('/api/v1/clinical/licence/me').set(doc.auth).expect(200)).body.practising).toBe(true);
    // an expired licence stops practice: the same check says no once the date has passed
    await h.owner.query(`UPDATE practitioner_licences SET issued_on = current_date - 400, expires_on = current_date - 1 WHERE id=$1`, [sub.id]);
    await onDuty(doc).expect(403);
    // revoking needs a verified licence and a reason
    expect((await h.owner.query(`SELECT 1 FROM audit_events WHERE action='licence.verified' AND resource_id=$1`, [sub.id])).rowCount).toBe(1);
  });

  it('nobody verifies their own licence', async () => {
    const both = await as(['physician', 'medical_director'], { licensed: false });
    await http().post('/api/v1/auth/role/switch').set(both.auth).send({ role: 'physician' }).expect(204);
    const sub = (await http().post('/api/v1/clinical/licence').set(both.auth).send({ licenceNo: 'MDCN-777777', issuedOn: addDays(lagosToday(), -5), expiresOn: addDays(lagosToday(), 300) }).expect(201)).body;
    await http().post('/api/v1/auth/role/switch').set(both.auth).send({ role: 'medical_director' }).expect(204);
    await http().post(`/api/v1/clinical/licence/${sub.id}/decision`).set(both.auth).send({ decision: 'verified' }).expect(403);
  });
});

describe('triage and the patient queue', () => {
  it('a nurse sorts the queue; emergencies jump ahead; doctors see only the patients sent to them; patients see their place', async () => {
    await h.owner.query('UPDATE duty_shifts SET ended_early_at = now() WHERE ended_early_at IS NULL');   // the licence tests above left a doctor on duty
    await h.owner.query(`UPDATE intakes SET created_at = now() - interval '3 days'`);                      // requests from other specs are stale (older than the 48 hour queue window); count only ours
    const nurse = await as(['triage_nurse']), docA = await as(['physician']), docB = await as(['physician']);
    await onDuty(nurse).expect(200); await onDuty(docA).expect(200); await onDuty(docB).expect(200);

    const m1 = await member(), m2 = await member(), m3 = await member();
    const i1 = await intake(m1), i2 = await intake(m2), i3 = await intake(m3, 'I have chest pain and it is getting worse');
    const board0 = (await http().get('/api/v1/clinical/triage/board').set(nurse.auth).expect(200)).body;
    expect(board0.items[0].id).toBe(i3);                                                                       // untriaged red flag shows first, provisionally an emergency
    expect(board0.items[0].priority).toBe('emergency');
    expect(board0.doctors.map((d: { id: string }) => d.id)).toEqual(expect.arrayContaining([docA.id, docB.id]));
    expect(JSON.stringify(board0)).not.toMatch(/headache|chest pain/);                                         // the board never carries the patient's words

    // doctors see nothing until the nurse has sent patients on (a nurse is on duty)
    expect(((await http().get('/api/v1/clinical/waiting').set(docA.auth).expect(200)).body.items as unknown[]).length).toBe(0);

    // m1: routine, to doctor A with a note. m2: routine, to any doctor.
    await http().post(`/api/v1/clinical/triage/${i1}`).set(nurse.auth).send({ priority: 'routine', doctorId: docA.id, note: 'check blood pressure too' }).expect(200);
    await http().post(`/api/v1/clinical/triage/${i2}`).set(nurse.auth).send({ priority: 'routine' }).expect(200);
    const seenA = (await http().get('/api/v1/clinical/waiting').set(docA.auth).expect(200)).body.items as { id: string; priority: string; hasNote: boolean }[];
    const seenB = (await http().get('/api/v1/clinical/waiting').set(docB.auth).expect(200)).body.items as { id: string }[];
    expect(seenA.map((x) => x.id)).toEqual(expect.arrayContaining([i1, i2]));
    expect(seenB.map((x) => x.id)).toContain(i2);
    expect(seenB.map((x) => x.id)).not.toContain(i1);                                                          // sent to doctor A only
    expect(seenA.find((x) => x.id === i1)?.hasNote).toBe(true);
    expect((await http().get(`/api/v1/clinical/waiting/${i1}`).set(docA.auth).expect(200)).body.triageNote).toBe('check blood pressure too');
    expect((await http().get(`/api/v1/clinical/waiting/${i1}`).set(docB.auth).expect(200)).body.triageNote).toBeNull();   // not their patient

    // patient view: m3 (emergency, untriaged) is first; m1 and m2 wait behind
    const q3 = (await http().get('/api/v1/members/me/queue').set(m3.auth).expect(200)).body;
    expect(q3).toMatchObject({ state: 'waiting', priority: 'emergency', position: 1, ahead: 0, doctorsOnDuty: 2 });
    const q2 = (await http().get('/api/v1/members/me/queue').set(m2.auth).expect(200)).body;
    expect(q2.ahead).toBe(2); expect(q2.position).toBe(3);
    expect(q2.etaMinutes).toBe(Math.ceil(3 / 2) * 10);                                                         // two doctors, ten minutes each (placeholder)
    expect(JSON.stringify(q2)).not.toMatch(/headache|chest|[0-9a-f]{8}-[0-9a-f]{4}/);                          // counts only: no ids, nobody else's details

    // the nurse downgrades the red flag to urgent and sends them to doctor B; the alert is answered at the same time
    await http().post(`/api/v1/clinical/triage/${i3}`).set(nurse.auth).send({ priority: 'urgent', doctorId: docB.id }).expect(200);
    expect((await h.owner.query(`SELECT acknowledged_at FROM red_flag_events WHERE intake_id=$1`, [i3])).rows[0].acknowledged_at).not.toBeNull();
    // an emergency decision on m2 moves them to the front, ahead of m3 (urgent) and m1 (routine)
    await http().post(`/api/v1/clinical/triage/${i2}`).set(nurse.auth).send({ priority: 'emergency' }).expect(200);
    expect((await http().get('/api/v1/members/me/queue').set(m2.auth).expect(200)).body).toMatchObject({ priority: 'emergency', position: 1, ahead: 0 });
    expect((await http().get('/api/v1/members/me/queue').set(m1.auth).expect(200)).body.ahead).toBe(2);

    // rules: a doctor who is not on duty cannot be chosen; only nurses triage; bad input is refused; the audit trail holds no words
    const off = await as(['physician']);
    await http().post(`/api/v1/clinical/triage/${i1}`).set(nurse.auth).send({ priority: 'routine', doctorId: off.id }).expect(409);
    await http().post(`/api/v1/clinical/triage/${i1}`).set(docA.auth).send({ priority: 'routine' }).expect(403);
    await http().post(`/api/v1/clinical/triage/${i1}`).set(nurse.auth).send({ priority: 'whenever' }).expect(400);
    await http().get('/api/v1/clinical/triage/board').set(m1.auth).expect(403);
    const audit = JSON.stringify((await h.owner.query(`SELECT metadata FROM audit_events WHERE action='triage.decided'`)).rows);
    expect(audit).not.toMatch(/blood pressure|chest/);

    // once a doctor starts the consultation the patient is "with a doctor", and leaves the queue
    for (const [m, i, d] of [[m2, i2, docA]] as const) {
      await h.owner.query(`INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'placeholder-v0',current_date-400,current_date+200) ON CONFLICT DO NOTHING`, [m.id]);
      await http().post('/api/v1/clinical/consultations').set(d.auth).send({ intakeId: i }).expect(201);
      expect((await http().get('/api/v1/members/me/queue').set(m.auth).expect(200)).body.state).toBe('with_doctor');
    }
    expect((await http().get('/api/v1/members/me/queue').set(m1.auth).expect(200)).body.ahead).toBe(1);
  });

  it('with nobody on the triage desk, doctors see new patients straight away so no one waits for an empty desk', async () => {
    await h.owner.query('UPDATE duty_shifts SET ended_early_at = now() WHERE ended_early_at IS NULL');
    const doc = await as(['physician']); const m = await member(); const id = await intake(m);
    const seen = (await http().get('/api/v1/clinical/waiting').set(doc.auth).expect(200)).body.items as { id: string }[];
    expect(seen.map((x) => x.id)).toContain(id);
  });

  it('an unlicensed nurse cannot triage', async () => {
    await h.owner.query('UPDATE duty_shifts SET ended_early_at = now() WHERE ended_early_at IS NULL');
    const nurse = await as(['triage_nurse'], { licensed: false }); const m = await member(); const id = await intake(m);
    await h.owner.query(`INSERT INTO duty_shifts(user_id, role, ends_at) VALUES ($1,'triage_nurse', now() + interval '2 hours')`, [nurse.id]);
    expect((await http().post(`/api/v1/clinical/triage/${id}`).set(nurse.auth).send({ priority: 'routine' }).expect(403)).body.reason).toBe('LICENCE_REQUIRED');
  });
});

describe('address search covers the whole country', () => {
  it('adds the chosen state and town to the search so a place is found where it really is', async () => {
    const seen: string[] = [];
    const geo = { name: 'test', live: true, roadKm: async () => null, geocode: async (q: string) => { seen.push(q); return [{ lat: 7.77, lon: 4.56, label: 'Station Road, Osogbo, Osun, Nigeria' }, { lat: 6.5, lon: 3.3, label: 'Osogbo Street, Yaba, Lagos, Nigeria' }]; } };
    const g = await bootApp({ geo });
    try {
      const u = await seedUser(g, ['member']);
      const s = await g.app.get(SessionService).create(u.id, ['otp'], null);
      const r = (await request(g.app.getHttpServer()).post('/api/v1/members/me/address/lookup').set({ Authorization: `Bearer ${s.token}` }).send({ query: 'Station road', state: 'Osun', town: 'Osogbo' }).expect(200)).body;
      expect(seen[0]).toBe('Station road, Osogbo, Osun, Nigeria');
      expect(seen[1]).toBe('Osogbo, Osun, Nigeria');                                                             // the town itself is also searched, as a fallback choice
      expect(r.places.every((x: { label: string }) => x.label.includes('Osun'))).toBe(true);                     // the Lagos street of the same name is dropped
      expect(r.places.some((x: { label: string }) => x.label.includes('Lagos'))).toBe(false);
      expect(r.places[0].label).toContain('Osun');
    } finally { await g.close(); }
  });
});
