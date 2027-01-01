import request from 'supertest';
import { Harness, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';

let h: Harness;
beforeAll(async () => { h = await bootApp(); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());
async function as(roles: string[], factors: string[]) {
  const u = await seedUser(h, roles);
  const s = await h.app.get(SessionService).create(u.id, factors, null);
  return { id: u.id, auth: { Authorization: `Bearer ${s.token}` } };
}
const fakeReg = { id: 'AAAA', rawId: 'AAAA', type: 'public-key', response: { clientDataJSON: 'e30', attestationObject: 'o2NmbXRkbm9uZQ' }, clientExtensionResults: {} };

describe('security key (WebAuthn) sign-in for system administrators', () => {
  it('is only for administrators who have already passed the authenticator step', async () => {
    const notAdmin = await as(['physician'], ['otp', 'mfa']);
    await http().post('/api/v1/auth/webauthn/register/options').set(notAdmin.auth).expect(403);
    const early = await as(['system_admin'], ['otp']);
    await http().post('/api/v1/auth/webauthn/register/options').set(early.auth).expect(401);
    await http().get('/api/v1/auth/webauthn/status').set(early.auth).expect(401);
  });

  it('issues a one-time challenge, refuses a forged registration, and never lets a challenge be reused', async () => {
    const admin = await as(['system_admin'], ['otp', 'mfa']);
    expect((await http().get('/api/v1/auth/webauthn/status').set(admin.auth).expect(200)).body).toEqual({ registered: 0, signedInWithKey: false });
    const opts = (await http().post('/api/v1/auth/webauthn/register/options').set(admin.auth).expect(200)).body;
    expect(opts.challenge).toBeTruthy();
    expect(opts.rp.id).toBe('localhost');
    expect(opts.attestation).toBe('none');
    await http().post('/api/v1/auth/webauthn/register/verify').set(admin.auth).send({ response: fakeReg }).expect(400);      // forged
    await http().post('/api/v1/auth/webauthn/register/verify').set(admin.auth).send({ response: fakeReg }).expect(400);      // challenge already used: "start again"
    expect((await h.owner.query('SELECT count(*)::int n FROM webauthn_credentials WHERE user_id=$1', [admin.id])).rows[0].n).toBe(0);
    const session = (await h.owner.query(`SELECT count(*)::int n FROM sessions WHERE user_id=$1 AND 'hardware_key' = ANY(assurance)`, [admin.id])).rows[0].n;
    expect(session).toBe(0);                                                                                                  // a failed attempt never upgrades the session
  });

  it('cannot sign in with a key when none is registered, or with a key that belongs to someone else', async () => {
    const a = await as(['system_admin'], ['otp', 'mfa']), b = await as(['system_admin'], ['otp', 'mfa']);
    await http().post('/api/v1/auth/webauthn/login/options').set(a.auth).expect(400);
    await h.owner.query(`INSERT INTO webauthn_credentials(user_id, credential_id, public_key, counter) VALUES ($1,'KEY-OF-B',decode('00','hex'),0)`, [b.id]);
    await http().post('/api/v1/auth/webauthn/login/options').set(b.auth).expect(200);
    const login = { id: 'KEY-OF-B', rawId: 'KEY-OF-B', type: 'public-key', response: { clientDataJSON: 'e30', authenticatorData: 'AA', signature: 'AA' }, clientExtensionResults: {} };
    await http().post('/api/v1/auth/webauthn/login/options').set(a.auth).expect(400);
    await h.owner.query(`INSERT INTO webauthn_credentials(user_id, credential_id, public_key, counter) VALUES ($1,'KEY-OF-A',decode('00','hex'),0)`, [a.id]);
    await http().post('/api/v1/auth/webauthn/login/options').set(a.auth).expect(200);
    await http().post('/api/v1/auth/webauthn/login/verify').set(a.auth).send({ response: login }).expect(401);              // B's key, A's session
    expect((await h.owner.query(`SELECT count(*)::int n FROM audit_events WHERE actor_user_id=$1 AND action='auth.webauthn.login' AND outcome='denied'`, [a.id])).rows[0].n).toBe(1);
  });
});
