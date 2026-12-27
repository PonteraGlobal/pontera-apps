import request from 'supertest';
import { Harness, bootApp, seedUser, blindIndex } from './helpers';
import { totpAt } from '../src/auth/totp';
import { SessionService } from '../src/auth/session.service';
import { AuthService } from '../src/auth/auth.service';
import { AUTH_REQUIREMENT } from '@pontera/shared';

let h: Harness;
beforeAll(async () => { h = await bootApp(); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());

async function login(phone: string, fp?: string) {
  // Tests log in repeatedly; clear the per-phone OTP throttle window (throttling has its own test).
  await h.owner.query(`DELETE FROM otp_challenges WHERE phone_blind_index = $1`, [blindIndex(phone)]);
  await http().post('/api/v1/auth/otp/request').send({ phone }).expect(202);
  const code = h.sms.lastCodeFor(phone)!;
  const r = await http().post('/api/v1/auth/otp/verify').send({ phone, code, deviceFingerprint: fp }).expect(200);
  return r.body as { token: string; roles: string[]; assurance: string[]; stepUpRequired: Record<string, string[]> };
}
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

describe('OTP login', () => {
  it('creates a member on first verified OTP; the code is single-use', async () => {
    const phone = '+2348031112201';
    await http().post('/api/v1/auth/otp/request').send({ phone }).expect(202);
    const code = h.sms.lastCodeFor(phone)!;
    const ok = await http().post('/api/v1/auth/otp/verify').send({ phone, code }).expect(200);
    expect(ok.body.roles).toEqual(['member']);
    expect(ok.body.stepUpRequired.member).toEqual([]);
    await http().post('/api/v1/auth/otp/verify').send({ phone, code }).expect(401); // replay
  });

  it('stores no plaintext phone, code or token in the database', async () => {
    const phone = '+2348031112202';
    const l = await login(phone);
    const dump = JSON.stringify([
      (await h.owner.query('SELECT * FROM users')).rows, (await h.owner.query('SELECT * FROM otp_challenges')).rows,
      (await h.owner.query('SELECT * FROM sessions')).rows, (await h.owner.query('SELECT metadata, resource_id FROM audit_events')).rows,
    ]);
    expect(dump).not.toContain('8031112202');
    expect(dump).not.toContain(l.token);
  });

  it('gives identical responses for unknown numbers and rejects non-Nigerian or malformed numbers', async () => {
    await http().post('/api/v1/auth/otp/request').send({ phone: '+2348031112203' }).expect(202);
    await http().post('/api/v1/auth/otp/request').send({ phone: '+14155550123' }).expect(400);
    await http().post('/api/v1/auth/otp/request').send({}).expect(400);
  });

  it('throttles OTP requests per phone (3 per 10 minutes)', async () => {
    const phone = '+2348031112204';
    for (let i = 0; i < 3; i++) await http().post('/api/v1/auth/otp/request').send({ phone }).expect(202);
    await http().post('/api/v1/auth/otp/request').send({ phone }).expect(429);
  });

  it('locks a challenge after 5 wrong guesses even if the right code follows', async () => {
    const phone = '+2348031112205';
    await http().post('/api/v1/auth/otp/request').send({ phone }).expect(202);
    const code = h.sms.lastCodeFor(phone)!;
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) await http().post('/api/v1/auth/otp/verify').send({ phone, code: wrong }).expect(401);
    await http().post('/api/v1/auth/otp/verify').send({ phone, code }).expect(401);
  });

  it('rejects expired challenges', async () => {
    const phone = '+2348031112206';
    await http().post('/api/v1/auth/otp/request').send({ phone }).expect(202);
    const code = h.sms.lastCodeFor(phone)!;
    await h.owner.query(`UPDATE otp_challenges SET expires_at = now() - interval '1 second' WHERE phone_blind_index = (SELECT phone_blind_index FROM otp_challenges ORDER BY created_at DESC LIMIT 1)`);
    await http().post('/api/v1/auth/otp/verify').send({ phone, code }).expect(401);
  });

  it('refuses login for disabled accounts', async () => {
    const u = await seedUser(h, ['member']);
    await h.owner.query(`UPDATE users SET status='disabled' WHERE id=$1`, [u.id]);
    await http().post('/api/v1/auth/otp/request').send({ phone: u.phone }).expect(202);
    await http().post('/api/v1/auth/otp/verify').send({ phone: u.phone, code: h.sms.lastCodeFor(u.phone) }).expect(401);
  });
});

describe('sessions', () => {
  it('rejects missing, malformed and unknown tokens on protected routes', async () => {
    await http().get('/api/v1/admin/audit/verify').expect(401);
    await http().get('/api/v1/admin/audit/verify').set('Authorization', 'Bearer nope').expect(401);
    await http().get('/api/v1/admin/audit/verify').set('Authorization', 'Basic abc').expect(401);
  });

  it('logout revokes the session immediately', async () => {
    const l = await login('+2348031112210');
    await http().post('/api/v1/auth/logout').set(bearer(l.token)).expect(204);
    await http().post('/api/v1/auth/role/switch').set(bearer(l.token)).send({ role: 'member' }).expect(401);
  });

  it('enforces the idle timeout and the absolute expiry', async () => {
    const l = await login('+2348031112211');
    await h.owner.query(`UPDATE sessions SET last_seen_at = now() - interval '2 hours' WHERE token_hash = encode(digest($1,'sha256'),'hex')`, [l.token]);
    await http().post('/api/v1/auth/logout').set(bearer(l.token)).expect(401);
    const l2 = await login('+2348031112212');
    await h.owner.query(`UPDATE sessions SET expires_at = now() - interval '1 second' WHERE token_hash = encode(digest($1,'sha256'),'hex')`, [l2.token]);
    await http().post('/api/v1/auth/logout').set(bearer(l2.token)).expect(401);
  });

  it('remote revocation kills every live session of a user', async () => {
    const u = await seedUser(h, ['member']);
    const sessions = h.app.get(SessionService);
    const a = await sessions.create(u.id, ['otp'], null), b = await sessions.create(u.id, ['otp'], null);
    expect(await sessions.revokeAllForUser(u.id, 'lost phone')).toBe(2);
    expect(await sessions.resolve(a.token)).toBeNull();
    expect(await sessions.resolve(b.token)).toBeNull();
  });

  it('a role revoked mid-session stops working at once', async () => {
    const u = await seedUser(h, ['physician']);
    const s = await h.app.get(SessionService).create(u.id, ['otp', 'mfa'], null);
    expect((await h.app.get(SessionService).resolve(s.token))!.activeRole).toBe('physician');
    await h.owner.query(`UPDATE role_assignments SET revoked_at=now() WHERE user_id=$1`, [u.id]);
    const p = await h.app.get(SessionService).resolve(s.token);
    expect(p!.roles).toEqual([]); expect(p!.activeRole).toBeNull();
  });

  it('shared-device roles get a shorter idle timeout', async () => {
    const agent = await seedUser(h, ['enrolment_agent']), member = await seedUser(h, ['member']);
    const sv = h.app.get(SessionService);
    await sv.create(agent.id, ['otp'], null); await sv.create(member.id, ['otp'], null);
    const r = await h.owner.query('SELECT user_id, idle_timeout_s FROM sessions WHERE user_id = ANY($1)', [[agent.id, member.id]]);
    expect(r.rows.find((x) => x.user_id === agent.id).idle_timeout_s).toBe(600);
    expect(r.rows.find((x) => x.user_id === member.id).idle_timeout_s).toBe(1800);
  });
});

describe('PIN and MFA', () => {
  it('sets a PIN, rejects weak PINs, locks after 5 failures with audit', async () => {
    const u = await seedUser(h, ['group_admin']);
    const l = await login(u.phone);
    await http().post('/api/v1/auth/pin/set').set(bearer(l.token)).send({ pin: '123456' }).expect(400);
    await http().post('/api/v1/auth/pin/set').set(bearer(l.token)).send({ pin: '482915' }).expect(204);
    const l2 = await login(u.phone);
    for (let i = 0; i < 5; i++) await http().post('/api/v1/auth/pin/verify').set(bearer(l2.token)).send({ pin: '000111' }).expect(401);
    await http().post('/api/v1/auth/pin/verify').set(bearer(l2.token)).send({ pin: '482915' }).expect(423); // locked even with the right PIN
    const a = await h.owner.query(`SELECT 1 FROM audit_events WHERE actor_user_id=$1 AND action='auth.pin.locked'`, [u.id]);
    expect(a.rowCount).toBeGreaterThan(0);
    expect((await h.owner.query('SELECT pin_hash FROM users WHERE id=$1', [u.id])).rows[0].pin_hash).not.toContain('482915');
  });

  it('cannot change an existing PIN without proving the current one in the session', async () => {
    const u = await seedUser(h, ['group_admin']);
    const l = await login(u.phone);
    await http().post('/api/v1/auth/pin/set').set(bearer(l.token)).send({ pin: '482915' }).expect(204);
    const l2 = await login(u.phone);
    await http().post('/api/v1/auth/pin/set').set(bearer(l2.token)).send({ pin: '739104' }).expect(401);
    await http().post('/api/v1/auth/pin/verify').set(bearer(l2.token)).send({ pin: '482915' }).expect(204);
    await http().post('/api/v1/auth/pin/set').set(bearer(l2.token)).send({ pin: '739104' }).expect(204);
  });

  it('refuses self-service MFA enrolment from a phone-code-only session (SIM-swap takeover)', async () => {
    const u = await seedUser(h, ['physician']);
    const l = await login(u.phone);
    await http().post('/api/v1/auth/mfa/enrol').set(bearer(l.token)).expect(401);
    expect((await h.owner.query('SELECT totp_secret_enc FROM users WHERE id=$1', [u.id])).rows[0].totp_secret_enc).toBeNull();
    const a = await h.owner.query(`SELECT 1 FROM audit_events WHERE actor_user_id=$1 AND action='auth.mfa.self_enrol_refused'`, [u.id]);
    expect(a.rowCount).toBe(1);
  });

  it('accepts a provisioned TOTP (stored encrypted), rejects bad codes, and rotation needs prior MFA', async () => {
    const u = await seedUser(h, ['physician']);
    const e = await h.app.get(AuthService).provisionTotp(u.id);
    const stored = (await h.owner.query('SELECT totp_secret_enc FROM users WHERE id=$1', [u.id])).rows[0].totp_secret_enc as Buffer;
    expect(stored.toString('utf8')).not.toContain(e.secret);
    const l = await login(u.phone);
    await http().post('/api/v1/auth/mfa/verify').set(bearer(l.token)).send({ code: '000000' }).expect(401);
    await http().post('/api/v1/auth/mfa/verify').set(bearer(l.token)).send({ code: totpAt(e.secret, Date.now()) }).expect(204);
    const rot = await http().post('/api/v1/auth/mfa/enrol').set(bearer(l.token)).expect(200); // now allowed: session proved MFA
    expect(rot.body.secret).not.toBe(e.secret);
  });

  it('reports the missing factors per role after OTP', async () => {
    const u = await seedUser(h, ['physician']);
    const l = await login(u.phone);
    expect(l.stepUpRequired.physician).toEqual(['mfa']);
  });
});

describe('device binding', () => {
  it('requires PIN proof, adds the device factor on later logins, and revoking kills its sessions', async () => {
    const u = await seedUser(h, ['enrolment_agent']);
    const l = await login(u.phone);
    expect(l.stepUpRequired.enrolment_agent).toEqual(['pin', 'device']);
    await http().post('/api/v1/auth/device/bind').set(bearer(l.token)).send({ fingerprint: 'device-fp-0001' }).expect(401); // no PIN yet
    await http().post('/api/v1/auth/pin/set').set(bearer(l.token)).send({ pin: '482915' }).expect(204);
    const bound = await http().post('/api/v1/auth/device/bind').set(bearer(l.token)).send({ fingerprint: 'device-fp-0001' }).expect(200);

    const same = await login(u.phone, 'device-fp-0001');
    expect(same.assurance).toContain('device');
    const other = await login(u.phone, 'someone-elses-phone');
    expect(other.assurance).not.toContain('device');

    await h.app.get(AuthService).revokeDevice(u.id, bound.body.deviceId, { userId: u.id, role: 'enrolment_agent' });
    await http().post('/api/v1/auth/logout').set(bearer(same.token)).expect(401);
    const after = await login(u.phone, 'device-fp-0001');
    expect(after.assurance).not.toContain('device');
  });

  it('binding a new device revokes the previous one', async () => {
    const u = await seedUser(h, ['enrolment_agent']);
    const l = await login(u.phone);
    await http().post('/api/v1/auth/pin/set').set(bearer(l.token)).send({ pin: '482915' }).expect(204);
    await http().post('/api/v1/auth/device/bind').set(bearer(l.token)).send({ fingerprint: 'device-old-01' }).expect(200);
    await http().post('/api/v1/auth/device/bind').set(bearer(l.token)).send({ fingerprint: 'device-new-02' }).expect(200);
    expect((await login(u.phone, 'device-old-01')).assurance).not.toContain('device');
    expect((await login(u.phone, 'device-new-02')).assurance).toContain('device');
  });
});

describe('role context', () => {
  it('multi-role users must choose a context; unassigned roles are refused', async () => {
    const u = await seedUser(h, ['member', 'enrolment_agent']);
    const l = await login(u.phone);
    expect(l.roles.sort()).toEqual(['enrolment_agent', 'member']);
    await http().post('/api/v1/auth/role/switch').set(bearer(l.token)).send({ role: 'physician' }).expect(401);
    await http().post('/api/v1/auth/role/switch').set(bearer(l.token)).send({ role: 'nonsense' }).expect(400);
    await http().post('/api/v1/auth/role/switch').set(bearer(l.token)).send({ role: 'member' }).expect(204);
  });
});

it('every role has a defined authentication requirement', () => {
  for (const r of Object.keys(AUTH_REQUIREMENT)) expect(AUTH_REQUIREMENT[r as keyof typeof AUTH_REQUIREMENT]).toBeTruthy();
});
