import request from 'supertest';
import { Harness, blindIndex, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { lagosToday } from '../src/members/members.controller';
import { CONSENT_WORDING_VERSION, LIMITS } from '../src/enrolment/consent';
import { addDays } from '@pontera/shared';

let h: Harness;
beforeAll(async () => { h = await bootApp(); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());
const today = () => lagosToday();

async function as(roles: string[], active?: string, consent = true) {
  const u = await seedUser(h, roles, undefined, consent);
  const s = await h.app.get(SessionService).create(u.id, ['otp', 'pin', 'device', 'mfa'], null);
  const auth = { Authorization: `Bearer ${s.token}` };
  const role = active ?? (roles.length === 1 ? roles[0] : undefined);
  if (role && role !== 'member') await http().post('/api/v1/auth/role/switch').set(auth).send({ role });
  return { id: u.id, phone: u.phone, auth };
}
/** A fresh session for an existing user (roles are read when a session starts). */
async function sessionFor(id: string, role: string) {
  const s = await h.app.get(SessionService).create(id, ['otp', 'pin', 'device', 'mfa'], null);
  const auth = { Authorization: `Bearer ${s.token}` };
  await http().post('/api/v1/auth/role/switch').set(auth).send({ role }).expect(204);
  return auth;
}
const raw = async (sql: string, p: unknown[] = []) => (await h.owner.query(sql, p)).rows;
let n = 0;
const ref = () => `ref-${Date.now()}-${++n}-abcdef`;
const phoneNo = () => `0803${String(1000000 + Math.floor(Math.random() * 8999999))}`;

describe('consent centre', () => {
  it('starts with nothing agreed, records each change as a new row, and never edits history', async () => {
    const m = await as(['member'], undefined, false);
    let r = (await http().get('/api/v1/members/me/consents').set(m.auth).expect(200)).body;
    expect(r.wordingStatus).toMatch(/placeholder/); expect(r.items.every((i: { granted: boolean }) => !i.granted)).toBe(true);
    await http().put('/api/v1/members/me/consents/analytics').set(m.auth).send({ granted: true }).expect(204);
    await http().put('/api/v1/members/me/consents/analytics').set(m.auth).send({ granted: false }).expect(204);
    r = (await http().get('/api/v1/members/me/consents').set(m.auth).expect(200)).body;
    expect(r.items.find((i: { purpose: string }) => i.purpose === 'analytics').granted).toBe(false);
    expect((await raw(`SELECT granted FROM consent_records WHERE subject_user_id=$1 AND purpose='analytics' ORDER BY created_at, id`, [m.id])).map((x) => x.granted)).toEqual([true, false]);
    await http().put('/api/v1/members/me/consents/nonsense').set(m.auth).send({ granted: true }).expect(400);
    await http().put('/api/v1/members/me/consents/analytics').set(m.auth).send({}).expect(400);
    await expect(h.db.query(`UPDATE consent_records SET granted=true`)).rejects.toThrow();   // the app role has no UPDATE
    await expect(h.db.query(`DELETE FROM consent_records`)).rejects.toThrow();
  });

  it('is closed to people who are not members, and one member never sees another\'s', async () => {
    await http().get('/api/v1/members/me/consents').expect(401);
    await http().get('/api/v1/members/me/consents').set((await as(['physician'])).auth).expect(403);
    const a = await as(['member']), b = await as(['member']);
    await http().put('/api/v1/members/me/consents/analytics').set(a.auth).send({ granted: true }).expect(204);
    const r = (await http().get('/api/v1/members/me/consents').set(b.auth).expect(200)).body;
    expect(r.items.find((i: { purpose: string }) => i.purpose === 'analytics').granted).toBe(false);
  });
});

describe('dependants', () => {
  const kid = { fullName: 'Tola Dependant', bornOn: '2018-04-02', relationship: 'child', guardianConsent: true };

  it('adds, lists with age, encrypts at rest, records guardian consent, and audits without names', async () => {
    const g = await as(['member']);
    const id = (await http().post('/api/v1/members/me/dependants').set(g.auth).send(kid).expect(201)).body.id;
    await http().post('/api/v1/members/me/dependants').set(g.auth).send({ ...kid, fullName: 'Ade Grown', bornOn: '2000-01-01', relationship: 'sibling' }).expect(201);
    const r = (await http().get('/api/v1/members/me/dependants').set(g.auth).expect(200)).body;
    expect(r.rules).toBe('placeholder'); expect(r.items).toHaveLength(2);
    const k = r.items.find((x: { id: string }) => x.id === id);
    expect(k).toMatchObject({ fullName: 'Tola Dependant', relationship: 'child', needsOwnConsent: false }); expect(k.ageYears).toBeGreaterThanOrEqual(7);
    expect(r.items.find((x: { fullName: string }) => x.fullName === 'Ade Grown').needsOwnConsent).toBe(true);   // an adult needs their own consent
    const row = (await raw('SELECT full_name_enc, born_on_enc FROM dependants WHERE id=$1', [id]))[0];
    expect(Buffer.from(row.full_name_enc).toString('utf8')).not.toContain('Tola'); expect(Buffer.from(row.born_on_enc).toString('utf8')).not.toContain('2018');
    expect((await raw(`SELECT method, granted FROM consent_records WHERE dependant_id=$1`, [id]))).toEqual([{ method: 'guardian', granted: true }]);
    const audit = (await raw(`SELECT metadata::text m FROM audit_events WHERE action='dependant.added' AND actor_user_id=$1`, [g.id])).map((x) => x.m).join('');
    expect(audit).not.toMatch(/Tola|2018/);
  });

  it('enforces the (placeholder) limit, validates dates, needs the guardian\'s consent, and keeps dependants private to their guardian', async () => {
    const g = await as(['member']);
    await http().post('/api/v1/members/me/dependants').set(g.auth).send({ ...kid, guardianConsent: false }).expect(400);
    await http().post('/api/v1/members/me/dependants').set(g.auth).send({ ...kid, bornOn: addDays(today(), 3) }).expect(400);
    await http().post('/api/v1/members/me/dependants').set(g.auth).send({ ...kid, bornOn: '2018-02-31' }).expect(400);
    await http().post('/api/v1/members/me/dependants').set(g.auth).send({ ...kid, bornOn: '1850-01-01' }).expect(400);
    await http().post('/api/v1/members/me/dependants').set(g.auth).send({ ...kid, relationship: 'cousin' }).expect(400);
    const ids: string[] = [];
    for (let i = 0; i < LIMITS.maxDependants; i++) ids.push((await http().post('/api/v1/members/me/dependants').set(g.auth).send(kid).expect(201)).body.id);
    await http().post('/api/v1/members/me/dependants').set(g.auth).send(kid).expect(400);
    const other = await as(['member']);
    expect((await http().get('/api/v1/members/me/dependants').set(other.auth).expect(200)).body.items).toEqual([]);
    await http().delete(`/api/v1/members/me/dependants/${ids[0]}`).set(other.auth).expect(404);
    await http().delete(`/api/v1/members/me/dependants/${ids[0]}`).set(g.auth).expect(204);
    await http().delete(`/api/v1/members/me/dependants/${ids[0]}`).set(g.auth).expect(404);
    expect((await http().get('/api/v1/members/me/dependants').set(g.auth).expect(200)).body.items).toHaveLength(LIMITS.maxDependants - 1);
    await http().get('/api/v1/members/me/dependants').set((await as(['pharmacy'])).auth).expect(403);
    expect((await raw(`SELECT granted FROM consent_records WHERE dependant_id=$1 ORDER BY created_at, id`, [ids[0]])).map((x) => x.granted)).toEqual([true, false]);
  });
});

describe('agents: apply, approve, suspend', () => {
  it('a member applies, only a supervisor decides, nobody approves themselves, approval grants the role and suspension removes it', async () => {
    const cand = await as(['member']);
    await http().post('/api/v1/enrolment/agent-applications').set(cand.auth).send({}).expect(400);
    await http().post('/api/v1/enrolment/agent-applications').set(cand.auth).send({ area: 'Mushin, Lagos' }).expect(201);
    await http().post('/api/v1/enrolment/agent-applications').set(cand.auth).send({ area: 'Mushin, Lagos' }).expect(409);
    expect((await http().get('/api/v1/enrolment/me/agent').set(cand.auth).expect(200)).body).toMatchObject({ status: 'applied', area: 'Mushin, Lagos' });
    // cannot use agent features yet, cannot see the queue, cannot approve
    await http().get('/api/v1/enrolment/batch').set(cand.auth).expect(403);
    await http().get('/api/v1/enrolment/agent-applications').set(cand.auth).expect(403);
    await http().post(`/api/v1/enrolment/agent-applications/${cand.id}/decision`).set(cand.auth).send({ decision: 'approve', note: 'me' }).expect(403);
    await http().get('/api/v1/enrolment/agent-applications').set((await as(['support_agent'])).auth).expect(403);

    const sup = await as(['member', 'agent_supervisor'], 'agent_supervisor');
    const q = (await http().get('/api/v1/enrolment/agent-applications').set(sup.auth).expect(200)).body.items;
    const mine = q.find((x: { userId: string }) => x.userId === cand.id);
    expect(mine).toMatchObject({ area: 'Mushin, Lagos', status: 'applied' }); expect(mine.phone).toMatch(/^•••• \d{4}$/); expect(JSON.stringify(q)).not.toContain(cand.phone);
    // a supervisor who also applied cannot decide their own application
    await http().post('/api/v1/enrolment/agent-applications').set(await sessionFor(sup.id, 'member')).send({ area: 'Ikeja' }).expect(201);
    await http().post(`/api/v1/enrolment/agent-applications/${sup.id}/decision`).set(await sessionFor(sup.id, 'agent_supervisor')).send({ decision: 'approve', note: 'myself' }).expect(409);

    await http().post(`/api/v1/enrolment/agent-applications/${cand.id}/decision`).set(sup.auth).send({ decision: 'approve' }).expect(400);
    expect((await http().post(`/api/v1/enrolment/agent-applications/${cand.id}/decision`).set(sup.auth).send({ decision: 'approve', note: 'Known to the area office' }).expect(200)).body.status).toBe('active');
    await http().post(`/api/v1/enrolment/agent-applications/${cand.id}/decision`).set(sup.auth).send({ decision: 'approve', note: 'again' }).expect(409);
    expect((await raw(`SELECT granted_by FROM role_assignments WHERE user_id=$1 AND role='enrolment_agent' AND revoked_at IS NULL`, [cand.id]))[0].granted_by).toBe(sup.id);
    await http().get('/api/v1/enrolment/batch').set(await sessionFor(cand.id, 'enrolment_agent')).expect(200);

    await http().post(`/api/v1/enrolment/agent-applications/${cand.id}/decision`).set(sup.auth).send({ decision: 'suspend', note: 'cash mismatch' }).expect(200);
    expect((await raw(`SELECT 1 FROM role_assignments WHERE user_id=$1 AND role='enrolment_agent' AND revoked_at IS NULL`, [cand.id]))).toHaveLength(0);
    await http().get('/api/v1/enrolment/batch').set(await sessionFor(cand.id, 'member')).expect(403);
    const trail = (await raw(`SELECT action FROM audit_events WHERE resource_id=$1 AND action LIKE 'agent.%' ORDER BY seq`, [cand.id])).map((x) => x.action);
    expect(trail).toEqual(expect.arrayContaining(['agent.applied', 'agent.approve', 'agent.suspend']));
  });
});

describe('capture by an agent (offline sync)', () => {
  async function activeAgent() {
    const a = await as(['member']);
    await http().post('/api/v1/enrolment/agent-applications').set(a.auth).send({ area: 'Ajegunle' }).expect(201);
    const sup = await as(['agent_supervisor']);
    await http().post(`/api/v1/enrolment/agent-applications/${a.id}/decision`).set(sup.auth).send({ decision: 'approve', note: 'Approved' }).expect(200);
    return { id: a.id, auth: await sessionFor(a.id, 'enrolment_agent') };
  }
  const item = (over: Record<string, unknown> = {}) => ({
    clientRef: ref(), phone: phoneNo(), fullName: 'Chidi Okafor', language: 'en',
    consent: { method: 'agent_signature', proofRef: 'scan-0001', wordingVersion: CONSENT_WORDING_VERSION, purposes: ['care_delivery', 'contact_sms'] },
    identity: { type: 'nin_slip', reference: 'NIN-99887766554' },
    dependants: [{ fullName: 'Ngozi Okafor', bornOn: '2015-06-01', relationship: 'child' }], ...over,
  });

  it('serves the wording to show, and only to agents', async () => {
    const a = await activeAgent();
    const w = (await http().get('/api/v1/enrolment/wording').set(a.auth).expect(200)).body;
    expect(w.version).toBe(CONSENT_WORDING_VERSION); expect(w.status).toMatch(/placeholder/);
    expect(w.items.map((i: { purpose: string }) => i.purpose)).not.toContain('group_status_sharing');
    await http().get('/api/v1/enrolment/wording').set((await as(['member'])).auth).expect(403);
  });

  it('creates a member with proof-backed consent, encrypted evidence and dependants; a retry is harmless; the member can then sign in', async () => {
    const a = await activeAgent();
    const it1 = item();
    const res = (await http().post('/api/v1/enrolment/batch').set(a.auth).send({ items: [it1] }).expect(200)).body.results;
    expect(res).toEqual([{ clientRef: it1.clientRef, status: 'accepted' }]);
    const again = (await http().post('/api/v1/enrolment/batch').set(a.auth).send({ items: [it1] }).expect(200)).body.results;
    expect(again[0].status).toBe('duplicate_ignored');

    const u = (await raw('SELECT id, display_name_enc FROM users WHERE phone_blind_index=$1', [blindIndex(`+234${it1.phone.slice(1)}`)]))[0];
    expect(u).toBeDefined();
    expect(Buffer.from(u.display_name_enc).toString('utf8')).not.toContain('Chidi');
    expect((await raw(`SELECT 1 FROM role_assignments WHERE user_id=$1 AND role='member'`, [u.id]))).toHaveLength(1);
    const consents = await raw(`SELECT purpose, method, proof_ref, captured_by, wording_version FROM consent_records WHERE subject_user_id=$1 ORDER BY purpose`, [u.id]);
    expect(consents.map((c) => c.purpose)).toEqual(['care_delivery', 'contact_sms']);
    expect(consents.every((c) => c.method === 'agent_signature' && c.proof_ref === 'scan-0001' && c.captured_by === a.id)).toBe(true);
    const ev = (await raw('SELECT evidence_type, evidence_ref_enc FROM enrolments WHERE member_user_id=$1', [u.id]))[0];
    expect(ev.evidence_type).toBe('nin_slip'); expect(Buffer.from(ev.evidence_ref_enc).toString('utf8')).not.toContain('99887766554');
    const dep = (await raw('SELECT full_name_enc, added_via FROM dependants WHERE guardian_user_id=$1', [u.id]));
    expect(dep).toHaveLength(1); expect(dep[0].added_via).toBe('agent'); expect(Buffer.from(dep[0].full_name_enc).toString('utf8')).not.toContain('Ngozi');

    // the member signs in with the same phone and lands on the account the agent made, and sees their dependant
    await h.owner.query(`DELETE FROM otp_challenges WHERE phone_blind_index = $1`, [blindIndex(`+234${it1.phone.slice(1)}`)]);
    const e164 = `+234${it1.phone.slice(1)}`;
    await http().post('/api/v1/auth/otp/request').send({ phone: e164 }).expect(202);
    const login = (await http().post('/api/v1/auth/otp/verify').send({ phone: e164, code: h.sms.lastCodeFor(e164)! }).expect(200)).body;
    const mem = { Authorization: `Bearer ${login.token}` };
    const deps = (await http().get('/api/v1/members/me/dependants').set(mem).expect(200)).body.items;
    expect(deps).toHaveLength(1); expect(deps[0].fullName).toBe('Ngozi Okafor');
    const cons = (await http().get('/api/v1/members/me/consents').set(mem).expect(200)).body.items;
    expect(cons.find((c: { purpose: string }) => c.purpose === 'care_delivery')).toMatchObject({ granted: true, method: 'agent_signature' });
  });

  it('reports each record on its own: conflict, rejected (with reasons), accepted; nothing is created for the bad ones', async () => {
    const a = await activeAgent();
    const taken = await seedUser(h, ['member']);
    const good = item(), dupPhone = item({ phone: taken.phone.replace('+234', '0') }), badWording = item({ consent: { ...item().consent, wordingVersion: 'old-v0' } }),
      noCare = item({ consent: { ...item().consent, purposes: ['contact_sms'] } }), badPhone = item({ phone: '12345' }), noEvidenceRef = item({ identity: { type: 'voters_card' } }),
      noProof = item({ consent: { ...item().consent, proofRef: '' } }), groupConsent = item({ consent: { ...item().consent, purposes: ['care_delivery', 'group_status_sharing'] } }),
      futureKid = item({ dependants: [{ fullName: 'X Y', bornOn: addDays(today(), 10), relationship: 'child' }] });
    const items = [good, dupPhone, badWording, noCare, badPhone, noEvidenceRef, noProof, groupConsent, futureKid];
    const res = (await http().post('/api/v1/enrolment/batch').set(a.auth).send({ items }).expect(200)).body.results as { clientRef: string; status: string; problems?: string[] }[];
    expect(res.map((r) => r.status)).toEqual(['accepted', 'conflict', 'rejected', 'rejected', 'rejected', 'rejected', 'rejected', 'rejected', 'rejected']);
    expect(res[2].problems!.join()).toMatch(/wordingVersion/); expect(res[3].problems!.join()).toMatch(/care_delivery/); expect(res[7].problems!.join()).toMatch(/group/);
    for (const bad of [badWording, noCare, badPhone, noEvidenceRef, noProof, groupConsent, futureKid])
      expect(await raw('SELECT 1 FROM enrolments WHERE client_ref=$1', [bad.clientRef])).toHaveLength(0);
    expect((await raw('SELECT 1 FROM enrolments WHERE member_user_id=$1', [taken.id]))).toHaveLength(0);   // the existing account was not touched
    await http().post('/api/v1/enrolment/batch').set(a.auth).send({ items: [] }).expect(400);
    await http().post('/api/v1/enrolment/batch').set(a.auth).send({ items: Array.from({ length: 51 }, () => item()) }).expect(400);
  });

  it('shows an agent only their own batch, masked; refuses non-agents and agents who are not active; leaves no personal data in the audit trail', async () => {
    const a = await activeAgent(), b = await activeAgent();
    const mine = item({ fullName: 'Folake Adeyemi' });
    await http().post('/api/v1/enrolment/batch').set(a.auth).send({ items: [mine] }).expect(200);
    const listA = (await http().get('/api/v1/enrolment/batch').set(a.auth).expect(200)).body.items;
    expect(listA).toHaveLength(1); expect(listA[0]).toMatchObject({ name: 'Folake A.', memberHasSignedIn: false }); expect(listA[0].phone).toMatch(/^•••• \d{4}$/);
    expect(JSON.stringify(listA)).not.toContain(mine.phone);
    expect((await http().get('/api/v1/enrolment/batch').set(b.auth).expect(200)).body.items).toEqual([]);
    await http().get('/api/v1/enrolment/batch').set((await as(['member'])).auth).expect(403);
    await http().post('/api/v1/enrolment/batch').set((await as(['member'])).auth).send({ items: [item()] }).expect(403);
    // an account holding the role without an active profile cannot capture
    const rogue = await as(['enrolment_agent']);
    await http().post('/api/v1/enrolment/batch').set(rogue.auth).send({ items: [item()] }).expect(400);
    const audit = (await raw(`SELECT metadata::text m, resource_id r FROM audit_events WHERE action='enrolment.captured' AND actor_user_id=$1`, [a.id]));
    expect(audit.map((x) => x.m + x.r).join('')).not.toMatch(/Folake|Okafor|NIN-|\+234|0803/);
  });
});

describe('groups', () => {
  it('a member starts a group, invites by phone, the invitee accepts, and the admin sees payment status only', async () => {
    const boss = await as(['member']);
    const gid = (await http().post('/api/v1/groups').set(boss.auth).send({ name: 'Mushin Tailors' }).expect(201)).body.id;
    const admin = await sessionFor(boss.id, 'group_admin');
    expect((await http().get('/api/v1/groups').set(admin).expect(200)).body.items.map((g: { id: string }) => g.id)).toContain(gid);
    const ada = await seedUser(h, ['member']), bola = await seedUser(h, ['member']);
    await http().post(`/api/v1/groups/${gid}/invitations`).set(admin).send({ phone: ada.phone, label: 'Ada, cutter' }).expect(201);
    await http().post(`/api/v1/groups/${gid}/invitations`).set(admin).send({ phone: ada.phone, label: 'Ada again' }).expect(409);
    await http().post(`/api/v1/groups/${gid}/invitations`).set(admin).send({ phone: bola.phone.replace('+234', '0'), label: 'Bola' }).expect(201);
    await http().post(`/api/v1/groups/${gid}/invitations`).set(admin).send({ phone: boss.phone, label: 'me' }).expect(409);       // not oneself
    await http().post(`/api/v1/groups/${gid}/invitations`).set(admin).send({ phone: '123', label: 'x' }).expect(400);

    let roster = (await http().get(`/api/v1/groups/${gid}/roster`).set(admin).expect(200)).body.items;
    expect(roster.map((r: { label: string; status: string; cover: unknown }) => [r.label, r.status, r.cover])).toEqual([['Ada, cutter', 'invited', null], ['Bola', 'invited', null]]);
    expect(JSON.stringify(roster)).not.toMatch(/\+234|0803|0801/);

    const adaAuth = (await as(['member'])).auth; void adaAuth;
    const adaSess = { Authorization: `Bearer ${(await h.app.get(SessionService).create(ada.id, ['otp'], null)).token}` };
    const inv = (await http().get('/api/v1/members/me/group-invitations').set(adaSess).expect(200)).body.items;
    expect(inv).toEqual([expect.objectContaining({ groupName: 'Mushin Tailors', status: 'invited' })]);
    // someone else cannot answer Ada's invitation
    await http().post(`/api/v1/members/me/group-invitations/${inv[0].id}/accept`).set((await as(['member'])).auth).expect(404);
    await http().post(`/api/v1/members/me/group-invitations/${inv[0].id}/accept`).set(adaSess).expect(200);
    await http().post(`/api/v1/members/me/group-invitations/${inv[0].id}/accept`).set(adaSess).expect(404);
    expect((await raw(`SELECT granted FROM consent_records WHERE subject_user_id=$1 AND purpose='group_status_sharing'`, [ada.id]))).toEqual([{ granted: true }]);

    // Ada has paid up; Bola declines
    await h.owner.query(`INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'placeholder-v0',$2,$3)`, [ada.id, addDays(today(), -60), addDays(today(), 20)]);
    const bolaSess = { Authorization: `Bearer ${(await h.app.get(SessionService).create(bola.id, ['otp'], null)).token}` };
    const binv = (await http().get('/api/v1/members/me/group-invitations').set(bolaSess).expect(200)).body.items[0];
    await http().post(`/api/v1/members/me/group-invitations/${binv.id}/decline`).set(bolaSess).expect(200);
    roster = (await http().get(`/api/v1/groups/${gid}/roster`).set(admin).expect(200)).body.items;
    expect(roster).toEqual([expect.objectContaining({ label: 'Ada, cutter', status: 'active', cover: 'active' })]);
    const keys = Object.keys(roster[0]).sort();
    expect(keys).toEqual(['cover', 'id', 'invitedAt', 'label', 'phone', 'status']);       // no name, no dates, nothing clinical

    // leaving withdraws the sharing consent and removes them from the roster; the admin can also remove people
    await http().post(`/api/v1/members/me/group-memberships/${inv[0].id}/leave`).set(adaSess).expect(204);
    expect((await raw(`SELECT granted FROM consent_records WHERE subject_user_id=$1 AND purpose='group_status_sharing' ORDER BY created_at, id`, [ada.id])).map((x) => x.granted)).toEqual([true, false]);
    expect((await http().get(`/api/v1/groups/${gid}/roster`).set(admin).expect(200)).body.items).toEqual([]);
    await http().post(`/api/v1/groups/${gid}/invitations`).set(admin).send({ phone: ada.phone, label: 'Ada, back' }).expect(201);   // can be invited again
    const again = (await http().get(`/api/v1/groups/${gid}/roster`).set(admin).expect(200)).body.items[0];
    await http().delete(`/api/v1/groups/members/${again.id}`).set(admin).expect(204);
    await http().delete(`/api/v1/groups/members/${again.id}`).set(admin).expect(404);
  });

  it('keeps groups private to their administrator, and a group admin never reaches clinical or other members\' data', async () => {
    const a = await as(['member']), b = await as(['member']);
    const ga = (await http().post('/api/v1/groups').set(a.auth).send({ name: 'Alpha Group' }).expect(201)).body.id;
    await http().post('/api/v1/groups').set(b.auth).send({ name: 'Beta Group' }).expect(201);
    const adminA = await sessionFor(a.id, 'group_admin'), adminB = await sessionFor(b.id, 'group_admin');
    await http().post(`/api/v1/groups/${ga}/invitations`).set(adminB).send({ phone: phoneNo(), label: 'x' }).expect(404);       // not B's group
    expect((await http().get(`/api/v1/groups/${ga}/roster`).set(adminB).expect(200)).body.items).toEqual([]);
    expect((await http().get('/api/v1/groups').set(adminB).expect(200)).body.items.map((g: { id: string }) => g.id)).not.toContain(ga);
    // a plain member (active role member) cannot use the group admin routes; a group admin cannot read clinical routes
    await http().get(`/api/v1/groups/${ga}/roster`).set(a.auth).expect(403);
    await http().get('/api/v1/clinical/consultations').set(adminA).expect(403);
    await http().get('/api/v1/clinical/lab-orders').set(adminA).expect(403);
    await http().get('/api/v1/clinical/waiting').set(adminA).expect(403);
    await http().get(`/api/v1/groups/${ga}/roster`).expect(401);
  });

  it('caps how many groups one person can run (placeholder limit)', async () => {
    const m = await as(['member']);
    for (let i = 0; i < 3; i++) await http().post('/api/v1/groups').set(m.auth).send({ name: `Group ${i}` }).expect(201);
    await http().post('/api/v1/groups').set(m.auth).send({ name: 'One too many' }).expect(409);
    await http().post('/api/v1/groups').set(m.auth).send({ name: 'x' }).expect(400);
  });
});
