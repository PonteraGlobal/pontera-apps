import request from 'supertest';
import { Harness, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { DispensingPolicyService } from '../src/network/dispensing-policy.service';
import { AuditService } from '../src/audit/audit.service';
import { PLACEHOLDER_DISPENSING_POLICY, DispensingPolicy, evaluatePrescription } from '@pontera/shared';
import { addDays } from '@pontera/shared';
import { lagosToday } from '../src/members/members.controller';

let h: Harness;
beforeAll(async () => { h = await bootApp(); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());

async function as(role: string, factors = ['otp', 'mfa']) {
  const u = await seedUser(h, [role]);
  const s = await h.app.get(SessionService).create(u.id, factors, null);
  return { ...u, auth: { Authorization: `Bearer ${s.token}` } };
}
const today = () => lagosToday();
let n = 0;
const body = (over: Record<string, unknown> = {}) => ({
  name: `Test Pharmacy ${++n}`, licenceNo: `PCN-${Date.now()}-${n}`, licenceExpiresOn: addDays(today(), 365),
  addressText: '12 Example Street, Ikeja', state: 'Lagos', lat: 6.5, lon: 3.35, ...over,
});
/** Full onboarding through the API as a network manager. Each test uses its own latitude band so results never mix. */
async function active(nm: { auth: Record<string, string> }, over: Record<string, unknown> = {}, opts: { controlled?: boolean } = {}) {
  const r = await http().post('/api/v1/network/pharmacies').set(nm.auth).send(body(over)).expect(201);
  const id = r.body.id as string;
  await http().post(`/api/v1/network/pharmacies/${id}/verify-credentials`).set(nm.auth).expect(200);
  await http().post(`/api/v1/network/pharmacies/${id}/agreement`).set(nm.auth)
    .send({ termsVersion: 'pharmacy-terms-placeholder-v0', signedByName: 'A. Pharmacist', signedOn: today(), validUntil: addDays(today(), 365), evidenceRef: 'DOC-1' }).expect(200);
  if (opts.controlled) await http().post(`/api/v1/network/pharmacies/${id}/controlled-authorisation`).set(nm.auth).send({ reference: 'AUTH-1', validUntil: addDays(today(), 200) }).expect(200);
  return id;
}
const statusOf = async (id: string) => (await h.owner.query('SELECT status FROM pharmacies WHERE id=$1', [id])).rows[0].status as string;

describe('onboarding any licensed pharmacy under agreement', () => {
  it('applied -> credentials verified -> agreement recorded -> active, all audited', async () => {
    const nm = await as('network_manager');
    const r = await http().post('/api/v1/network/pharmacies').set(nm.auth).send(body({ lat: 10.5 })).expect(201);
    const id = r.body.id;
    expect(await statusOf(id)).toBe('applied');
    expect((await http().post(`/api/v1/network/pharmacies/${id}/verify-credentials`).set(nm.auth).expect(200)).body.status).toBe('agreement_pending');
    const ag = await http().post(`/api/v1/network/pharmacies/${id}/agreement`).set(nm.auth)
      .send({ termsVersion: 'pharmacy-terms-placeholder-v0', signedByName: 'A. Pharmacist', signedOn: today(), validUntil: addDays(today(), 365), evidenceRef: 'DOC-77' }).expect(200);
    expect(ag.body.status).toBe('active');
    const actions = (await h.owner.query(`SELECT action FROM audit_events WHERE resource_id=$1 ORDER BY seq`, [id])).rows.map((x) => x.action);
    expect(actions).toEqual(['network.pharmacy_applied', 'network.credentials_verified', 'network.agreement_recorded']);
  });

  it('works in the other order too: agreement first, then verification', async () => {
    const nm = await as('network_manager');
    const id = (await http().post('/api/v1/network/pharmacies').set(nm.auth).send(body({ lat: 11.5 })).expect(201)).body.id;
    expect((await http().post(`/api/v1/network/pharmacies/${id}/agreement`).set(nm.auth)
      .send({ termsVersion: 't1', signedByName: 'A. Pharmacist', signedOn: today(), validUntil: addDays(today(), 30), evidenceRef: 'DOC-2' })).body.status).toBe('applied');
    expect((await http().post(`/api/v1/network/pharmacies/${id}/verify-credentials`).set(nm.auth).expect(200)).body.status).toBe('active');
  });

  it('only a network manager may onboard; operations may read; members, clinicians and pharmacies may not', async () => {
    const nm = await as('network_manager'), ops = await as('operations_manager'), m = await as('member', ['otp']);
    const nurse = await as('triage_nurse'), ph = await as('pharmacy');
    for (const who of [ops, m, nurse, ph]) await http().post('/api/v1/network/pharmacies').set(who.auth).send(body()).expect(403);
    const id = (await http().post('/api/v1/network/pharmacies').set(nm.auth).send(body()).expect(201)).body.id;
    expect((await http().get('/api/v1/network/pharmacies').set(ops.auth).expect(200)).body.some((p: { id: string }) => p.id === id)).toBe(true);
    for (const who of [m, nurse, ph]) await http().get('/api/v1/network/pharmacies').set(who.auth).expect(403);
    await http().post(`/api/v1/network/pharmacies/${id}/verify-credentials`).set(ops.auth).expect(403);
    await http().post(`/api/v1/network/pharmacies/${id}/suspend`).set(ops.auth).send({ reason: 'not allowed' }).expect(403);
    await http().post('/api/v1/network/pharmacies').send(body()).expect(401);
  });

  it('requires step-up for network staff (phone code alone is not enough)', async () => {
    const weak = await as('network_manager', ['otp']);
    await http().post('/api/v1/network/pharmacies').set(weak.auth).send(body()).expect(403);
  });

  it('validates input, duplicate licences and expired licences', async () => {
    const nm = await as('network_manager');
    const ok = body({ lat: 12.5 });
    await http().post('/api/v1/network/pharmacies').set(nm.auth).send(ok).expect(201);
    await http().post('/api/v1/network/pharmacies').set(nm.auth).send({ ...body(), licenceNo: ok.licenceNo }).expect(409);
    await http().post('/api/v1/network/pharmacies').set(nm.auth).send(body({ lat: 95 })).expect(400);
    await http().post('/api/v1/network/pharmacies').set(nm.auth).send(body({ licenceExpiresOn: addDays(today(), -1) })).expect(400);
    await http().post('/api/v1/network/pharmacies').set(nm.auth).send(body({ licenceExpiresOn: 'soon' })).expect(400);
    await http().post('/api/v1/network/pharmacies').set(nm.auth).send({ name: 'x' }).expect(400);
    await http().post('/api/v1/network/pharmacies').set(nm.auth).send(body({ hours: { '9': [1, 2] } })).expect(400);
    await http().post('/api/v1/network/pharmacies/not-a-uuid/verify-credentials').set(nm.auth).expect(400);
    await http().post('/api/v1/network/pharmacies/00000000-0000-4000-8000-000000000000/verify-credentials').set(nm.auth).expect(404);
  });

  it('the database refuses to activate a pharmacy without verified credentials and a current agreement, even for the owner', async () => {
    const nm = await as('network_manager');
    const id = (await http().post('/api/v1/network/pharmacies').set(nm.auth).send(body({ lat: 13.5 })).expect(201)).body.id;
    await expect(h.owner.query(`UPDATE pharmacies SET status='active' WHERE id=$1`, [id])).rejects.toThrow(/credentials must be verified/);
    await h.owner.query(`UPDATE pharmacies SET credentials_verified_at=now() WHERE id=$1`, [id]);
    await expect(h.owner.query(`UPDATE pharmacies SET status='active' WHERE id=$1`, [id])).rejects.toThrow(/current agreement/);
    await expect(h.db.tx((c) => c.query(`UPDATE pharmacies SET status='active' WHERE id=$1`, [id]), { userId: nm.id })).rejects.toThrow(/current agreement/);
  });

  it('cannot verify an expired licence or re-verify a pharmacy', async () => {
    const nm = await as('network_manager');
    const id = await active(nm, { lat: 14.5 });
    await http().post(`/api/v1/network/pharmacies/${id}/verify-credentials`).set(nm.auth).expect(409);
    const id2 = (await http().post('/api/v1/network/pharmacies').set(nm.auth).send(body({ lat: 14.6 })).expect(201)).body.id;
    await h.owner.query(`UPDATE pharmacies SET licence_expires_on = $2 WHERE id=$1`, [id2, addDays(today(), -1)]);
    await http().post(`/api/v1/network/pharmacies/${id2}/verify-credentials`).set(nm.auth).expect(400);
  });

  it('suspends and reactivates; reactivation is refused once the agreement has lapsed', async () => {
    const nm = await as('network_manager');
    const id = await active(nm, { lat: 15.5 });
    await http().post(`/api/v1/network/pharmacies/${id}/suspend`).set(nm.auth).send({ reason: 'complaint under investigation' }).expect(200);
    expect(await statusOf(id)).toBe('suspended');
    await http().post(`/api/v1/network/pharmacies/${id}/suspend`).set(nm.auth).send({ reason: 'again please' }).expect(409);
    await http().post(`/api/v1/network/pharmacies/${id}/reactivate`).set(nm.auth).send({ reason: 'cleared by review' }).expect(200);
    expect(await statusOf(id)).toBe('active');
    await http().post(`/api/v1/network/pharmacies/${id}/suspend`).set(nm.auth).send({ reason: 'second time around' }).expect(200);
    await h.owner.query(`UPDATE pharmacy_agreements SET valid_until = $2, signed_on = $3 WHERE pharmacy_id=$1`, [id, addDays(today(), -1), addDays(today(), -30)]);
    expect((await http().post(`/api/v1/network/pharmacies/${id}/reactivate`).set(nm.auth).send({ reason: 'trying anyway' }).expect(409)).body.message).toMatch(/agreement/);
  });

  it('controlled-drug authorisation needs verified credentials and a future expiry', async () => {
    const nm = await as('network_manager');
    const id = (await http().post('/api/v1/network/pharmacies').set(nm.auth).send(body({ lat: 16.5 })).expect(201)).body.id;
    await http().post(`/api/v1/network/pharmacies/${id}/controlled-authorisation`).set(nm.auth).send({ reference: 'AUTH-9', validUntil: addDays(today(), 30) }).expect(409);
    await http().post(`/api/v1/network/pharmacies/${id}/verify-credentials`).set(nm.auth).expect(200);
    await http().post(`/api/v1/network/pharmacies/${id}/controlled-authorisation`).set(nm.auth).send({ reference: 'AUTH-9', validUntil: addDays(today(), -1) }).expect(400);
    await http().post(`/api/v1/network/pharmacies/${id}/controlled-authorisation`).set(nm.auth).send({ reference: 'AUTH-9', validUntil: addDays(today(), 30) }).expect(200);
  });
});

describe('routing a patient to a pharmacy', () => {
  const near = (lat: number, lon = 3.35) => `lat=${lat}&lon=${lon}`;

  it('chooses the nearest eligible pharmacy automatically and lists alternatives', async () => {
    const nm = await as('network_manager'), m = await as('member', ['otp']);
    const far = await active(nm, { lat: 20.1, lon: 3.35 }), close = await active(nm, { lat: 20.01, lon: 3.35 }), mid = await active(nm, { lat: 20.05, lon: 3.35 });
    const r = await http().get(`/api/v1/members/me/pharmacies/nearby?${near(20.0)}`).set(m.auth).expect(200);
    expect(r.body.chosen).toMatchObject({ id: close, reason: 'nearest' });
    expect(r.body.alternatives.map((a: { id: string }) => a.id)).toEqual([mid, far]);
    expect(r.body.chosen.name).toMatch(/Test Pharmacy/);
    expect(JSON.stringify(r.body)).not.toMatch(/licence|PCN-|AUTH-/i);   // no licence data to patients
  });

  it('the patient preference wins even when farther, and can be cleared', async () => {
    const nm = await as('network_manager'), m = await as('member', ['otp']);
    const close = await active(nm, { lat: 21.01 }), mine = await active(nm, { lat: 21.1 });
    await http().put('/api/v1/members/me/preferred-pharmacy').set(m.auth).send({ pharmacyId: mine }).expect(200);
    expect((await http().get('/api/v1/members/me/preferred-pharmacy').set(m.auth)).body.preferredPharmacyId).toBe(mine);
    const r = await http().get(`/api/v1/members/me/pharmacies/nearby?${near(21.0)}`).set(m.auth).expect(200);
    expect(r.body.chosen).toMatchObject({ id: mine, reason: 'patient_preference' });
    expect(r.body.alternatives[0].id).toBe(close);
    await http().put('/api/v1/members/me/preferred-pharmacy').set(m.auth).send({ pharmacyId: null }).expect(200);
    expect((await http().get(`/api/v1/members/me/pharmacies/nearby?${near(21.0)}`).set(m.auth)).body.chosen.id).toBe(close);
  });

  it('falls back to the nearest, and says why, when the preferred pharmacy is suspended', async () => {
    const nm = await as('network_manager'), m = await as('member', ['otp']);
    const close = await active(nm, { lat: 22.01 }), mine = await active(nm, { lat: 22.02 });
    await http().put('/api/v1/members/me/preferred-pharmacy').set(m.auth).send({ pharmacyId: mine }).expect(200);
    await http().post(`/api/v1/network/pharmacies/${mine}/suspend`).set(nm.auth).send({ reason: 'licence query raised' }).expect(200);
    const r = await http().get(`/api/v1/members/me/pharmacies/nearby?${near(22.0)}`).set(m.auth).expect(200);
    expect(r.body.chosen.id).toBe(close);
    expect(r.body.preferenceNotUsed).toEqual({ reasons: ['NOT_ACTIVE'] });
  });

  it('skips closed pharmacies, and ones whose licence expired after activation', async () => {
    const nm = await as('network_manager'), m = await as('member', ['otp']);
    const closed = await active(nm, { lat: 23.001, hours: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), null])) });
    const lapsed = await active(nm, { lat: 23.002 });
    const good = await active(nm, { lat: 23.05 });
    await h.owner.query(`UPDATE pharmacies SET licence_expires_on = $2 WHERE id=$1`, [lapsed, addDays(today(), -1)]);
    const r = await http().get(`/api/v1/members/me/pharmacies/nearby?${near(23.0)}`).set(m.auth).expect(200);
    expect(r.body.chosen.id).toBe(good);
    expect([r.body.chosen, ...r.body.alternatives].map((x: { id: string }) => x.id)).not.toContain(closed);
    expect([r.body.chosen, ...r.body.alternatives].map((x: { id: string }) => x.id)).not.toContain(lapsed);
  });

  it('routes controlled drugs only to pharmacies with a current controlled authorisation', async () => {
    const nm = await as('network_manager'), m = await as('member', ['otp']);
    const plain = await active(nm, { lat: 24.001 }), authorised = await active(nm, { lat: 24.05 }, { controlled: true });
    expect((await http().get(`/api/v1/members/me/pharmacies/nearby?${near(24.0)}`).set(m.auth)).body.chosen.id).toBe(plain);
    expect((await http().get(`/api/v1/members/me/pharmacies/nearby?${near(24.0)}&controlled=true`).set(m.auth)).body.chosen.id).toBe(authorised);
  });

  it('returns no choice (not an error) when nobody is within range', async () => {
    const m = await as('member', ['otp']);
    const r = await http().get(`/api/v1/members/me/pharmacies/nearby?lat=-60&lon=100`).set(m.auth).expect(200);
    expect(r.body.chosen).toBeNull();
    expect(r.body.alternatives).toEqual([]);
  });

  it('rejects bad coordinates and unauthenticated or non-member callers', async () => {
    const m = await as('member', ['otp']), nm = await as('network_manager');
    for (const q of ['lat=abc&lon=3', 'lat=95&lon=3', 'lat=6', '', 'lat=&lon=']) await http().get(`/api/v1/members/me/pharmacies/nearby?${q}`).set(m.auth).expect(400);
    await http().get('/api/v1/members/me/pharmacies/nearby?lat=6&lon=3').expect(401);
    await http().get('/api/v1/members/me/pharmacies/nearby?lat=6&lon=3').set(nm.auth).expect(403);
  });

  it('refuses a preferred pharmacy that is not active, and does not store the patient location', async () => {
    const nm = await as('network_manager'), m = await as('member', ['otp']);
    const pending = (await http().post('/api/v1/network/pharmacies').set(nm.auth).send(body({ lat: 25.5 })).expect(201)).body.id;
    await http().put('/api/v1/members/me/preferred-pharmacy').set(m.auth).send({ pharmacyId: pending }).expect(404);
    await http().put('/api/v1/members/me/preferred-pharmacy').set(m.auth).send({ pharmacyId: 'nope' }).expect(400);
    await http().get(`/api/v1/members/me/pharmacies/nearby?lat=25.5&lon=3.35`).set(m.auth).expect(200);
    const cols = (await h.owner.query(`SELECT column_name FROM information_schema.columns WHERE table_name='preferred_pharmacies'`)).rows.map((r) => r.column_name).sort();
    expect(cols).toEqual(['member_user_id', 'pharmacy_id', 'updated_at']);
  });

  it('database policies: members see only active pharmacies and never agreements; preferences are private', async () => {
    const nm = await as('network_manager'), a = await as('member', ['otp']), b = await as('member', ['otp']);
    const id = await active(nm, { lat: 26.5 });
    const pending = (await http().post('/api/v1/network/pharmacies').set(nm.auth).send(body({ lat: 26.6 })).expect(201)).body.id;
    const seen = (await h.db.tx((c) => c.query('SELECT id FROM pharmacies'), { userId: a.id })).rows.map((r) => r.id);
    expect(seen).toContain(id); expect(seen).not.toContain(pending);
    expect((await h.db.tx((c) => c.query('SELECT 1 FROM pharmacy_agreements'), { userId: a.id })).rowCount).toBe(0);
    await expect(h.db.tx((c) => c.query(`UPDATE pharmacies SET status='suspended' WHERE id=$1`, [id]), { userId: a.id }).then((r) => { if (!r.rowCount) throw new Error('no rows'); })).rejects.toThrow();
    await http().put('/api/v1/members/me/preferred-pharmacy').set(a.auth).send({ pharmacyId: id }).expect(200);
    expect((await h.db.tx((c) => c.query('SELECT 1 FROM preferred_pharmacies'), { userId: b.id })).rowCount).toBe(0);
  });
});

describe('dispensing policy: changeable, two independent approvers, no self-approval', () => {
  const v2 = (version: string, edit?: (p: DispensingPolicy) => void): DispensingPolicy => {
    const p = JSON.parse(JSON.stringify(PLACEHOLDER_DISPENSING_POLICY)) as DispensingPolicy;
    p.version = version; p.source = 'Test amendment to reflect a regulation change';
    edit?.(p);
    return p;
  };
  const reason = 'Regulation amended; reviewed by counsel';
  const draft = (who: { auth: Record<string, string> }, doc: unknown) => http().post('/api/v1/admin/dispensing-policies').set(who.auth).send({ document: doc, reason });

  it('the database copy of the starting policy equals the shipped placeholder', async () => {
    const row = (await h.owner.query(`SELECT document, doc_status FROM dispensing_policy_versions WHERE version='placeholder-v0'`)).rows[0];
    expect(row.document).toEqual(PLACEHOLDER_DISPENSING_POLICY);
    expect(row.doc_status).toBe('placeholder');
  });

  it('system admin drafts; everyone else is refused; malformed or unsafe policies are rejected with reasons', async () => {
    const admin = await as('system_admin', ['otp', 'mfa', 'hardware_key']);
    const md = await as('medical_director'), m = await as('member', ['otp']), nurse = await as('triage_nurse');
    const ver = `t-${Date.now()}`;
    await draft(admin, v2(ver)).expect(201);
    for (const who of [md, m, nurse]) await draft(who, v2(`${ver}-x`)).expect(403);
    await draft(admin, v2(ver)).expect(409);
    const unsafe = await draft(admin, v2(`${ver}-u`, (p) => { p.classes.controlled_tier_1.pharmacistVerification = false; })).expect(400);
    expect(JSON.stringify(unsafe.body)).toMatch(/controlled classes must require/);
    await draft(admin, { nonsense: true }).expect(400);
    await http().post('/api/v1/admin/dispensing-policies').set(admin.auth).send({ document: v2(`${ver}-r`), reason: 'short' }).expect(400);
    const list = await http().get('/api/v1/admin/dispensing-policies').set(admin.auth).expect(200);
    expect(list.body.find((p: { version: string }) => p.version === ver)).toMatchObject({ state: 'draft', approvals: [] });
    await http().get('/api/v1/admin/dispensing-policies').set(nurse.auth).expect(403);
  });

  it('needs BOTH the Medical Director and Compliance before it can be activated, then takes effect immediately', async () => {
    const admin = await as('system_admin', ['otp', 'mfa', 'hardware_key']);
    const md = await as('medical_director'), dpo = await as('compliance_dpo');
    const ver = `t2-${Date.now()}`;
    await draft(admin, v2(ver, (p) => { p.classes.controlled_tier_1.maxDaysSupply = 10; })).expect(201);
    await http().post(`/api/v1/admin/dispensing-policies/${ver}/activate`).set(admin.auth).expect(409);        // no approvals
    await http().post(`/api/v1/admin/dispensing-policies/${ver}/approve`).set(md.auth).expect(200);
    await http().post(`/api/v1/admin/dispensing-policies/${ver}/approve`).set(md.auth).expect(409);           // not twice
    await http().post(`/api/v1/admin/dispensing-policies/${ver}/activate`).set(admin.auth).expect(409);        // one approval only
    await http().post(`/api/v1/admin/dispensing-policies/${ver}/approve`).set(dpo.auth).expect(200);
    await http().post(`/api/v1/admin/dispensing-policies/${ver}/activate`).set(md.auth).expect(403);           // activation is a configuration act
    await http().post(`/api/v1/admin/dispensing-policies/${ver}/activate`).set(admin.auth).expect(200);

    const svc = h.app.get(DispensingPolicyService);
    const active = await svc.active();
    expect(active.version).toBe(ver);
    const check = { drugClass: 'controlled_tier_1', prescriberRole: 'physician', daysSupply: 10, refills: 0, patientAgeYears: 30, delivery: true };
    expect(evaluatePrescription(active, check).allowed).toBe(true);                                    // new limit applies at once
    expect(evaluatePrescription(PLACEHOLDER_DISPENSING_POLICY, check).allowed).toBe(true);             // 10 <= 14 in the old one too
    expect(evaluatePrescription(PLACEHOLDER_DISPENSING_POLICY, { ...check, daysSupply: 14 }).allowed).toBe(true);
    expect(evaluatePrescription(active, { ...check, daysSupply: 14 }).allowed).toBe(false);             // stricter now
    const states = (await h.owner.query(`SELECT version, state FROM dispensing_policy_versions WHERE state IN ('active','retired')`)).rows;
    expect(states.filter((s) => s.state === 'active')).toEqual([{ version: ver, state: 'active' }]);
    expect((await h.owner.query(`SELECT count(*) n FROM audit_events WHERE resource_id=$1 AND action LIKE 'policy.dispensing.%'`, [ver])).rows[0].n).toBe('4');
    // restore the placeholder as the one active version so other tests see the starting state
    const back = `t2-back-${Date.now()}`;
    await draft(admin, v2(back)).expect(201);
    await http().post(`/api/v1/admin/dispensing-policies/${back}/approve`).set(md.auth).expect(200);
    await http().post(`/api/v1/admin/dispensing-policies/${back}/approve`).set(dpo.auth).expect(200);
    await http().post(`/api/v1/admin/dispensing-policies/${back}/activate`).set(admin.auth).expect(200);
  });

  it('one person cannot supply both approvals, even holding both roles', async () => {
    const admin = await as('system_admin', ['otp', 'mfa', 'hardware_key']);
    const both = await seedUser(h, ['medical_director', 'compliance_dpo']);
    const s = await h.app.get(SessionService).create(both.id, ['otp', 'mfa'], null);
    const auth = { Authorization: `Bearer ${s.token}` };
    const ver = `t3-${Date.now()}`;
    await draft(admin, v2(ver)).expect(201);
    await http().post('/api/v1/auth/role/switch').set(auth).send({ role: 'medical_director' }).expect(204);
    await http().post(`/api/v1/admin/dispensing-policies/${ver}/approve`).set(auth).expect(200);
    await http().post('/api/v1/auth/role/switch').set(auth).send({ role: 'compliance_dpo' }).expect(204);
    await http().post(`/api/v1/admin/dispensing-policies/${ver}/approve`).set(auth).expect(409);
    await http().post(`/api/v1/admin/dispensing-policies/${ver}/activate`).set(admin.auth).expect(409);
  });

  it('approval needs the right active role, full sign-in strength, and an existing draft', async () => {
    const admin = await as('system_admin', ['otp', 'mfa', 'hardware_key']);
    const weakMd = await as('medical_director', ['otp']), nurse = await as('triage_nurse'), md = await as('medical_director');
    const ver = `t4-${Date.now()}`;
    await draft(admin, v2(ver)).expect(201);
    await http().post(`/api/v1/admin/dispensing-policies/${ver}/approve`).set(weakMd.auth).expect(403);
    await http().post(`/api/v1/admin/dispensing-policies/${ver}/approve`).set(nurse.auth).expect(403);
    await http().post(`/api/v1/admin/dispensing-policies/${ver}/approve`).set(admin.auth).expect(403);
    await http().post(`/api/v1/admin/dispensing-policies/nope/approve`).set(md.auth).expect(409);
    await http().post(`/api/v1/admin/dispensing-policies/${ver}/approve`).expect(401);
  });

  it('the database enforces immutability, a single active version, and DB-level author separation', async () => {
    await expect(h.owner.query(`UPDATE dispensing_policy_versions SET document = '{}'::jsonb WHERE version='placeholder-v0'`)).rejects.toThrow(/immutable/);
    await expect(h.owner.query(`DELETE FROM dispensing_policy_versions WHERE version='placeholder-v0'`)).rejects.toThrow(/never deleted/);
    await expect(h.owner.query(`INSERT INTO dispensing_policy_versions(version, document, doc_status, state, change_reason) VALUES ('dup-active','{}'::jsonb,'placeholder','active','x')`)).rejects.toThrow();
    // a draft author who somehow holds an approver role still cannot approve their own draft
    const both = await seedUser(h, ['system_admin', 'medical_director']);
    const ver = `t5-${Date.now()}`;
    await h.db.tx((c) => c.query(`INSERT INTO dispensing_policy_versions(version, document, doc_status, change_reason, created_by) VALUES ($1,$2::jsonb,'placeholder','self drafted',$3)`,
      [ver, JSON.stringify(v2(ver)), both.id]), { userId: both.id });
    await expect(h.db.tx((c) => c.query(`SELECT approve_dispensing_policy($1,'medical_director')`, [ver]), { userId: both.id })).rejects.toThrow(/author/);
    // the runtime role cannot write approvals or flip state directly
    await expect(h.db.tx((c) => c.query(`INSERT INTO dispensing_policy_approvals(version, approver_user_id, approver_role) VALUES ($1,$2,'medical_director')`, [ver, both.id]), { userId: both.id })).rejects.toThrow();
    await expect(h.db.tx((c) => c.query(`UPDATE dispensing_policy_versions SET state='active' WHERE version=$1`, [ver]), { userId: both.id })).rejects.toThrow();
  });

  it('in production the placeholder policy is refused (it is not approved)', async () => {
    const prod = new DispensingPolicyService(h.db, { NODE_ENV: 'production' } as never, h.app.get(AuditService));
    await expect(prod.active()).rejects.toThrow(/not approved for production/);
    const dev = new DispensingPolicyService(h.db, { NODE_ENV: 'development' } as never, h.app.get(AuditService));
    await expect(dev.active()).resolves.toMatchObject({ status: 'placeholder' });
  });
});
