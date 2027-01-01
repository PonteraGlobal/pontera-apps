import { BadRequestException, ForbiddenException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, AuthenticatorTransportFuture, RegistrationResponseJSON } from '@simplewebauthn/server';
import { DB, ENV } from '../common/tokens';
import { Db } from '../db/db.service';
import { Env } from '../config/env';
import { AuditService } from '../audit/audit.service';
import { Principal, SessionService } from './session.service';

const CHALLENGE_MINUTES = 5;
interface CredRow { credential_id: string; public_key: Buffer; counter: string; transports: string[] }

/**
 * Security-key sign-in for system administrators (Implementation Framework: stronger sign-in for the most powerful role).
 * The first key can be added by a session that has already passed the authenticator-code step; further keys need a key sign-in.
 * Only public keys are stored. Challenges are single-use and expire in 5 minutes.
 */
@Injectable()
export class WebauthnService {
  private readonly rpID: string; private readonly origin: string;
  constructor(@Inject(DB) private readonly db: Db, @Inject(ENV) env: Env, private readonly sessions: SessionService, private readonly audit: AuditService) {
    this.origin = env.WEB_ORIGIN;
    this.rpID = env.WEBAUTHN_RP_ID ?? new URL(env.WEB_ORIGIN).hostname;
  }

  private requireAdmin(p: Principal) {
    if (!p.roles.includes('system_admin' as never)) throw new ForbiddenException('system administrators only');
    if (!p.assurance.includes('mfa')) throw new UnauthorizedException('enter your authenticator code first');
  }
  private async creds(userId: string) {
    return this.db.query<CredRow>('SELECT credential_id, public_key, counter::text, transports FROM webauthn_credentials WHERE user_id=$1', [userId]);
  }
  private async saveChallenge(sessionId: string, kind: 'register' | 'login', challenge: string) {
    await this.db.query(
      `INSERT INTO webauthn_challenges(session_id, kind, challenge, expires_at) VALUES ($1,$2,$3, now() + make_interval(mins => $4))
       ON CONFLICT (session_id, kind) DO UPDATE SET challenge=EXCLUDED.challenge, expires_at=EXCLUDED.expires_at`, [sessionId, kind, challenge, CHALLENGE_MINUTES]);
  }
  /** Read and delete in one step, so a challenge can never be used twice. */
  private async takeChallenge(sessionId: string, kind: 'register' | 'login'): Promise<string> {
    const r = await this.db.query<{ challenge: string }>(`DELETE FROM webauthn_challenges WHERE session_id=$1 AND kind=$2 AND expires_at > now() RETURNING challenge`, [sessionId, kind]);
    if (!r[0]) throw new BadRequestException('that request expired; start again');
    return r[0].challenge;
  }

  async status(p: Principal) {
    this.requireAdmin(p);
    return { registered: (await this.creds(p.userId)).length, signedInWithKey: p.assurance.includes('hardware_key') };
  }

  async registerOptions(p: Principal) {
    this.requireAdmin(p);
    const existing = await this.creds(p.userId);
    if (existing.length > 0 && !p.assurance.includes('hardware_key')) throw new ForbiddenException('sign in with a security key you already have before adding another');
    const opts = await generateRegistrationOptions({
      rpName: 'Pontera', rpID: this.rpID, userName: `admin-${p.userId.slice(0, 8)}`, userID: Buffer.from(p.userId.replace(/-/g, ''), 'hex'),
      attestationType: 'none', excludeCredentials: existing.map((c) => ({ id: c.credential_id, transports: c.transports as AuthenticatorTransportFuture[] })),
      authenticatorSelection: { residentKey: 'discouraged', userVerification: 'preferred' },
    });
    await this.saveChallenge(p.sessionId, 'register', opts.challenge);
    return opts;
  }

  async registerVerify(p: Principal, response: RegistrationResponseJSON, label?: string) {
    this.requireAdmin(p);
    const expectedChallenge = await this.takeChallenge(p.sessionId, 'register');
    let v;
    try { v = await verifyRegistrationResponse({ response, expectedChallenge, expectedOrigin: this.origin, expectedRPID: this.rpID }); }
    catch { await this.audit.record({ actorUserId: p.userId, action: 'auth.webauthn.register', outcome: 'denied' }); throw new BadRequestException('the security key could not be verified'); }
    if (!v.verified || !v.registrationInfo) throw new BadRequestException('the security key could not be verified');
    const c = v.registrationInfo.credential;
    await this.db.query(`INSERT INTO webauthn_credentials(user_id, credential_id, public_key, counter, transports, label) VALUES ($1,$2,$3,$4,$5,$6)`,
      [p.userId, c.id, Buffer.from(c.publicKey), c.counter, response.response.transports ?? [], label?.slice(0, 60) ?? null]);
    await this.sessions.addAssurance(p.sessionId, 'hardware_key');   // the key just proved it works: this session now counts as key-verified
    await this.audit.record({ actorUserId: p.userId, action: 'auth.webauthn.register', outcome: 'success' });
    return { registered: true };
  }

  async loginOptions(p: Principal) {
    this.requireAdmin(p);
    const existing = await this.creds(p.userId);
    if (existing.length === 0) throw new BadRequestException('no security key is registered yet');
    const opts = await generateAuthenticationOptions({ rpID: this.rpID, userVerification: 'preferred', allowCredentials: existing.map((c) => ({ id: c.credential_id, transports: c.transports as AuthenticatorTransportFuture[] })) });
    await this.saveChallenge(p.sessionId, 'login', opts.challenge);
    return opts;
  }

  async loginVerify(p: Principal, response: AuthenticationResponseJSON) {
    this.requireAdmin(p);
    const expectedChallenge = await this.takeChallenge(p.sessionId, 'login');
    const cred = (await this.creds(p.userId)).find((c) => c.credential_id === response.id);
    if (!cred) { await this.audit.record({ actorUserId: p.userId, action: 'auth.webauthn.login', outcome: 'denied' }); throw new UnauthorizedException('that key is not registered to you'); }
    let v;
    try {
      v = await verifyAuthenticationResponse({ response, expectedChallenge, expectedOrigin: this.origin, expectedRPID: this.rpID,
        credential: { id: cred.credential_id, publicKey: new Uint8Array(cred.public_key), counter: Number(cred.counter), transports: cred.transports as AuthenticatorTransportFuture[] } });
    } catch { await this.audit.record({ actorUserId: p.userId, action: 'auth.webauthn.login', outcome: 'denied' }); throw new UnauthorizedException('the security key check failed'); }
    if (!v.verified) throw new UnauthorizedException('the security key check failed');
    await this.db.query('UPDATE webauthn_credentials SET counter=$2, last_used_at=now() WHERE credential_id=$1', [cred.credential_id, v.authenticationInfo.newCounter]);
    await this.sessions.addAssurance(p.sessionId, 'hardware_key');
    await this.audit.record({ actorUserId: p.userId, action: 'auth.webauthn.login', outcome: 'success' });
    return { verified: true };
  }
}
