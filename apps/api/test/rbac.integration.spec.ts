import { Controller, Get } from '@nestjs/common';
import request from 'supertest';
import {
  PERMISSION_ACTIONS, PERMISSION_DOMAINS, ROLES, Role, REQUIRED_FACTORS, AUTH_REQUIREMENT, scopesFor,
} from '@pontera/shared';
import { Harness, bootApp, seedUser } from './helpers';
import { AuthenticatedOnly, RequirePermission } from '../src/rbac/rbac';
import { SessionService } from '../src/auth/session.service';

/** One real route per (domain, action) so the global guards are exercised exactly as in production. */
@Controller('t')
class MatrixProbe {
  @Get('undeclared') undeclared() { return { ok: true }; }
  @Get('authed') @AuthenticatedOnly() authed() { return { ok: true }; }
}
for (const d of PERMISSION_DOMAINS) for (const a of PERMISSION_ACTIONS) {
  const name = `${d}__${a}`;
  (MatrixProbe.prototype as unknown as Record<string, unknown>)[name] = function () { return { ok: true }; };
  const desc = Object.getOwnPropertyDescriptor(MatrixProbe.prototype, name)!;
  Get(`${d}/${a}`)(MatrixProbe.prototype, name, desc);
  RequirePermission(d, a)(MatrixProbe.prototype, name, desc);
}

let h: Harness;
beforeAll(async () => { h = await bootApp({ controllers: [MatrixProbe] }); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());

async function sessionFor(role: Role, factors: string[]) {
  const u = await seedUser(h, [role]);
  return (await h.app.get(SessionService).create(u.id, factors, null)).token;
}

describe('permission matrix enforced end-to-end by the HTTP guards', () => {
  // Fully authenticated session for each role: every (domain, action) must answer 200 iff the matrix grants it.
  describe.each([...ROLES])('role %s', (role) => {
    it('matches the matrix for every domain and action', async () => {
      const token = await sessionFor(role, [...REQUIRED_FACTORS[AUTH_REQUIREMENT[role]]]);
      const bad: string[] = [];
      for (const d of PERMISSION_DOMAINS) for (const a of PERMISSION_ACTIONS) {
        const want = scopesFor(role, d, a).length > 0 ? 200 : 403;
        const got = (await http().get(`/t/${d}/${a}`).set('Authorization', `Bearer ${token}`)).status;
        if (got !== want) bad.push(`${d}.${a}: want ${want} got ${got}`);
      }
      expect(bad).toEqual([]);
    });
  });
});

describe('guard behaviour', () => {
  it('denies by default: an undeclared route is forbidden even for an authenticated super-privileged role', async () => {
    const token = await sessionFor('compliance_dpo', ['otp', 'mfa']);
    await http().get('/t/undeclared').set('Authorization', `Bearer ${token}`).expect(403);
  });

  it('requires authentication before anything else', async () => {
    await http().get('/t/authed').expect(401);
    await http().get('/t/clinical/read').expect(401);
  });

  it('step-up: OTP alone is not enough for a physician; adding MFA unlocks the grant', async () => {
    const u = await seedUser(h, ['physician']);
    const s = await h.app.get(SessionService).create(u.id, ['otp'], null);
    const r = await http().get('/t/clinical/read').set('Authorization', `Bearer ${s.token}`).expect(403);
    expect(r.body.error).toBe('step_up_required'); expect(r.body.missing).toEqual(['mfa']);
    await h.app.get(SessionService).addAssurance(s.sessionId, 'mfa');
    await http().get('/t/clinical/read').set('Authorization', `Bearer ${s.token}`).expect(200);
  });

  it('a PIN cannot substitute for MFA', async () => {
    const t = await sessionFor('physician', ['otp', 'pin']);
    expect((await http().get('/t/clinical/read').set('Authorization', `Bearer ${t}`)).body.error).toBe('step_up_required');
  });

  it('system_admin fails closed: no hardware-key factor exists yet, so even with OTP+MFA nothing is reachable', async () => {
    const t = await sessionFor('system_admin', ['otp', 'mfa']);
    const r = await http().get('/t/system_config/read').set('Authorization', `Bearer ${t}`).expect(403);
    expect(r.body.missing).toEqual(['hardware_key']);
  });

  it('multi-role users need an explicit context and permissions never blend across roles', async () => {
    const u = await seedUser(h, ['member', 'physician']);
    const s = await h.app.get(SessionService).create(u.id, ['otp', 'mfa'], null);
    const r = await http().get('/t/clinical/read').set('Authorization', `Bearer ${s.token}`).expect(403);
    expect(r.body.error).toBe('role_context_required');
    await h.app.get(SessionService).switchRole(s.sessionId, 'member');
    // as member: own clinical read yes, clinical create (physician power) no
    await http().get('/t/clinical/read').set('Authorization', `Bearer ${s.token}`).expect(200);
    await http().get('/t/clinical/create').set('Authorization', `Bearer ${s.token}`).expect(403);
  });

  it('denials are audited with the actor, domain and reason (and no request content)', async () => {
    const u = await seedUser(h, ['support_agent']);
    const s = await h.app.get(SessionService).create(u.id, ['otp', 'mfa'], null);
    await http().get('/t/clinical/read').set('Authorization', `Bearer ${s.token}`).expect(403);
    const r = await h.owner.query(`SELECT * FROM audit_events WHERE actor_user_id=$1 AND action='rbac.denied'`, [u.id]);
    expect(r.rowCount).toBe(1);
    expect(r.rows[0]).toMatchObject({ resource_type: 'clinical', outcome: 'denied', actor_role: 'support_agent' });
  });
});

describe('admin endpoints', () => {
  it('audit verification is limited to compliance and (technical) system admin; executives are refused', async () => {
    const ok = await sessionFor('compliance_dpo', ['otp', 'mfa']);
    const r = await http().get('/api/v1/admin/audit/verify').set('Authorization', `Bearer ${ok}`).expect(200);
    expect(r.body).toEqual({ intact: true, firstBrokenSeq: null });
    const exec = await sessionFor('executive', ['otp', 'mfa']);
    await http().get('/api/v1/admin/audit/verify').set('Authorization', `Bearer ${exec}`).expect(403);
    const physician = await sessionFor('physician', ['otp', 'mfa']);
    await http().get('/api/v1/admin/audit/verify').set('Authorization', `Bearer ${physician}`).expect(403);
  });

  it('only the Medical Director can flip the AI kill switch; the change is reasoned and audited', async () => {
    const md = await sessionFor('medical_director', ['otp', 'mfa']);
    const fin = await sessionFor('finance_officer', ['otp', 'mfa']);
    await http().post('/api/v1/admin/ai/kill-switch').set('Authorization', `Bearer ${fin}`).send({ on: true, reason: 'because' }).expect(403);
    await http().post('/api/v1/admin/ai/kill-switch').set('Authorization', `Bearer ${md}`).send({ on: true }).expect(400);
    await http().post('/api/v1/admin/ai/kill-switch').set('Authorization', `Bearer ${md}`).send({ on: true, reason: 'abcd' }).expect(400); // < 5 chars
    await http().post('/api/v1/admin/ai/kill-switch').set('Authorization', `Bearer ${md}`).send({ on: true, reason: 'incident drill' }).expect(204);
    expect((await h.owner.query(`SELECT enabled FROM feature_flags WHERE key='ai.kill_switch'`)).rows[0].enabled).toBe(true);
    await http().post('/api/v1/admin/ai/kill-switch').set('Authorization', `Bearer ${md}`).send({ on: false, reason: 'drill finished' }).expect(204);
  });

  it('health endpoints are public', async () => {
    await http().get('/health/live').expect(200);
    await http().get('/health/ready').expect(200);
  });
});
