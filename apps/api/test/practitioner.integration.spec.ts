import request from 'supertest';
import { Harness, bootApp, seedUser } from './helpers';
import { addDays } from '@pontera/shared';
import { lagosToday } from '../src/members/members.controller';
import { SessionService } from '../src/auth/session.service';

let h: Harness;
beforeAll(async () => { h = await bootApp(); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());
async function as(roles: string[], factors = ['otp', 'mfa']) {
  const u = await seedUser(h, roles);
  const s = await h.app.get(SessionService).create(u.id, factors, null);
  const auth = { Authorization: `Bearer ${s.token}` };
  if (roles.length === 1 && roles[0] !== 'member') await http().post('/api/v1/auth/role/switch').set(auth).send({ role: roles[0] });
  return { id: u.id, auth };
}

describe('doctor registration, doctor name on the patient queue, and consultation history', () => {
  it('registers a doctor (name encrypted), names them to a patient only while the licence is verified, and lists the history', async () => {
    const doc = await as(['physician']), nurse = await as(['triage_nurse']), m = await as(['member'], ['otp']);
    expect((await http().get('/api/v1/clinical/licence/profile').set(doc.auth).expect(200)).body).toEqual({ registered: false });
    await http().put('/api/v1/clinical/licence/profile').set(doc.auth).send({ fullName: 'x' }).expect(400);
    const got = (await http().put('/api/v1/clinical/licence/profile').set(doc.auth).send({ fullName: 'Ada Okafor', qualification: 'MBBS', specialty: 'General practice' }).expect(200)).body;
    expect(got).toMatchObject({ registered: true, fullName: 'Ada Okafor', qualification: 'MBBS' });
    expect(((await h.owner.query('SELECT full_name_enc FROM practitioner_profiles WHERE user_id=$1', [doc.id])).rows[0].full_name_enc as Buffer).toString('utf8')).not.toContain('Okafor');
    expect(JSON.stringify((await h.owner.query(`SELECT metadata FROM audit_events WHERE actor_user_id=$1`, [doc.id])).rows)).not.toContain('Okafor');
    await http().put('/api/v1/clinical/licence/profile').set((await as(['member'], ['otp'])).auth).send({ fullName: 'Not A Doctor' }).expect(403);

    await http().post('/api/v1/clinical/duty/start').set(doc.auth).send({ hours: 2 }).expect(200);
    await http().post('/api/v1/clinical/duty/start').set(nurse.auth).send({ hours: 2 }).expect(200);
    await http().put('/api/v1/members/me/profile').set(m.auth).send({ contribution: { interval: 'weekly', amountKobo: 50000 } });
    const intake = (await http().post('/api/v1/intakes').set(m.auth).send({ complaint: 'Main concern: frequent yawning\nStarted: 1 to 3 days ago' }).expect(201)).body.id;

    const board = (await http().get('/api/v1/clinical/triage/board').set(nurse.auth).expect(200)).body;
    expect(board.doctors.map((d: { name: string }) => d.name)).toContain('Dr Ada Okafor');   // the nurse picks by name
    // before the nurse sorts: not triaged, no doctor named
    const before = (await http().get('/api/v1/members/me/queue').set(m.auth).expect(200)).body;
    expect(before).toMatchObject({ state: 'waiting', triaged: false, doctorName: null });
    await http().post(`/api/v1/clinical/triage/${intake}`).set(nurse.auth).send({ priority: 'routine', doctorId: doc.id }).expect(200);
    const after = (await http().get('/api/v1/members/me/queue').set(m.auth).expect(200)).body;
    expect(after).toMatchObject({ state: 'waiting', triaged: true, doctorName: 'Ada Okafor' });

    // licence revoked: the patient no longer sees the name
    await h.owner.query(`UPDATE practitioner_licences SET status='revoked' WHERE user_id=$1`, [doc.id]);
    expect((await http().get('/api/v1/members/me/queue').set(m.auth).expect(200)).body.doctorName).toBeNull();
    await h.owner.query(`UPDATE practitioner_licences SET status='verified' WHERE user_id=$1`, [doc.id]);

    const hist = (await http().get('/api/v1/members/me/history').set(m.auth).expect(200)).body.items;
    expect(hist).toHaveLength(1);
    expect(hist[0]).toMatchObject({ summary: 'frequent yawning', state: 'waiting', doctor: null, prescriptions: 0 });
    // nobody else can read this member's history
    expect((await http().get('/api/v1/members/me/history').set((await as(['member'], ['otp'])).auth).expect(200)).body.items).toHaveLength(0);
  });
});

describe('licence certificate upload', () => {
  const b64 = (b: Buffer) => b.toString('base64');
  it('stores the certificate encrypted, lets only the Medical Director open it (audited), and refuses fake or oversized files', async () => {
    const doc = await as(['physician']), md = await as(['medical_director']);
    const lic = { licenceNo: 'MDCN-777777', issuedOn: addDays(lagosToday(), -10), expiresOn: addDays(lagosToday(), 300) };
    const pdf = Buffer.from('%PDF-1.4\n certificate bytes SECRETWORD');
    const post = (certificate: unknown) => http().post('/api/v1/clinical/licence').set(doc.auth).send({ ...lic, certificate });
    await post({ fileName: 'cert.pdf', mimeType: 'application/pdf', dataBase64: b64(Buffer.from('not a pdf at all')) }).expect(400);      // content does not match
    await post({ fileName: 'cert.exe', mimeType: 'application/x-msdownload', dataBase64: b64(pdf) }).expect(400);                      // wrong type
    await post({ fileName: 'big.pdf', mimeType: 'application/pdf', dataBase64: b64(Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(2_600_000)])) }).expect(400);
    const sub = (await post({ fileName: 'my cert.pdf', mimeType: 'application/pdf', dataBase64: b64(pdf) }).expect(201)).body;
    const raw = (await h.owner.query('SELECT data_enc FROM licence_documents WHERE licence_id=$1', [sub.id])).rows[0].data_enc as Buffer;
    expect(raw.toString('latin1')).not.toContain('SECRETWORD');
    const mine = (await http().get('/api/v1/clinical/licence/me').set(doc.auth).expect(200)).body.items.find((x: { id: string }) => x.id === sub.id);
    expect(mine.certificate).toMatchObject({ fileName: 'my cert.pdf' });
    await http().get(`/api/v1/clinical/licence/${sub.id}/certificate`).set(doc.auth).expect(403);                                    // the doctor cannot pull it back out
    const got = (await http().get(`/api/v1/clinical/licence/${sub.id}/certificate`).set(md.auth).expect(200)).body;
    expect(Buffer.from(got.dataBase64, 'base64').toString()).toContain('SECRETWORD');
    expect(got.mimeType).toBe('application/pdf');
    expect((await h.owner.query(`SELECT 1 FROM audit_events WHERE action='licence.certificate_viewed' AND actor_user_id=$1`, [md.id])).rowCount).toBe(1);
    const review = (await http().get('/api/v1/clinical/licence/review').set(md.auth).expect(200)).body.items.find((x: { id: string }) => x.id === sub.id);
    expect(review.certificate).toMatchObject({ fileName: 'my cert.pdf' });
  });
});
