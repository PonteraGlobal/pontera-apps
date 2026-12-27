import { HttpException, HttpStatus, Inject, Injectable, UnauthorizedException, BadRequestException } from '@nestjs/common';
import { randomInt } from 'crypto';
import { Role, missingFactors } from '@pontera/shared';
import { CRYPTO, DB, ENV, SMS } from '../common/tokens';
import { Db } from '../db/db.service';
import { Env } from '../config/env';
import { FieldCrypto, hmacHex, safeEqualHex, sha256Hex } from '../common/crypto';
import { AuditService } from '../audit/audit.service';
import { SessionService, Principal } from './session.service';
import { SmsSender } from './sms';
import { normalizeNgPhone } from './phone';
import { hashPin, validatePinPolicy, verifyPin } from './pin';
import { generateTotpSecret, otpauthUri, verifyTotp } from './totp';

const OTP_TTL_S = 300;
const OTP_MAX_ATTEMPTS = 5;
const OTP_MAX_PER_10_MIN = 3;
const PIN_MAX_FAILURES = 5;
const PIN_LOCK_MINUTES = 15;

@Injectable()
export class AuthService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(ENV) private readonly env: Env,
    @Inject(CRYPTO) private readonly crypto: FieldCrypto,
    @Inject(SMS) private readonly sms: SmsSender,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
  ) {}

  private blindIndex(phoneE164: string): string { return hmacHex(this.env.BLIND_INDEX_KEY, phoneE164); }
  private otpHash(challengeId: string, code: string): string { return hmacHex(this.env.OTP_HMAC_KEY, `${challengeId}:${code}`); }

  // ------------------------------------------------------------------ OTP
  /** Always responds identically whether or not the number is known (no account enumeration). */
  async requestOtp(rawPhone: string): Promise<void> {
    const phone = normalizeNgPhone(rawPhone);
    if (!phone) throw new BadRequestException('invalid phone number');
    const bi = this.blindIndex(phone);
    const [{ n }] = await this.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM otp_challenges WHERE phone_blind_index=$1 AND created_at > now() - interval '10 minutes'`, [bi]);
    if (Number(n) >= OTP_MAX_PER_10_MIN) {
      await this.audit.record({ action: 'auth.otp.throttled', outcome: 'denied', resourceType: 'phone', resourceId: bi.slice(0, 12) });
      throw new HttpException('too many requests', HttpStatus.TOO_MANY_REQUESTS);
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const [{ id }] = await this.db.query<{ id: string }>(
      `INSERT INTO otp_challenges(phone_blind_index, code_hash, expires_at, id)
       VALUES ($1, 'pending', now() + make_interval(secs => $2), gen_random_uuid()) RETURNING id`, [bi, OTP_TTL_S]);
    await this.db.query('UPDATE otp_challenges SET code_hash=$2 WHERE id=$1', [id, this.otpHash(id, code)]);
    // Sent after the DB commit; the message carries no clinical content.
    await this.sms.send(phone, `Your Pontera code is ${code}. It expires in 5 minutes. Do not share it.`);
    await this.audit.record({ action: 'auth.otp.requested', outcome: 'success', resourceType: 'phone', resourceId: bi.slice(0, 12) });
  }

  async verifyOtp(rawPhone: string, code: string, deviceFingerprint?: string) {
    const phone = normalizeNgPhone(rawPhone);
    if (!phone || !/^\d{6}$/.test(code)) throw new UnauthorizedException('invalid or expired code');
    const bi = this.blindIndex(phone);

    const ok = await this.db.tx(async (c) => {
      const r = await c.query<{ id: string; code_hash: string; attempts: number }>(
        `SELECT id, code_hash, attempts FROM otp_challenges
         WHERE phone_blind_index=$1 AND consumed_at IS NULL AND expires_at > now()
         ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [bi]);
      const ch = r.rows[0];
      if (!ch || ch.attempts >= OTP_MAX_ATTEMPTS) return false;
      await c.query('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id=$1', [ch.id]);
      if (!safeEqualHex(ch.code_hash, this.otpHash(ch.id, code))) return false;
      await c.query('UPDATE otp_challenges SET consumed_at = now() WHERE id=$1', [ch.id]);
      return true;
    });
    if (!ok) {
      await this.audit.record({ action: 'auth.otp.failed', outcome: 'denied', resourceType: 'phone', resourceId: bi.slice(0, 12) });
      throw new UnauthorizedException('invalid or expired code');
    }

    let user = (await this.db.query<{ id: string; status: string }>('SELECT id, status FROM users WHERE phone_blind_index=$1', [bi]))[0];
    if (user && user.status !== 'active') {
      await this.audit.record({ actorUserId: user.id, action: 'auth.login.blocked', outcome: 'denied', metadata: { status: user.status } });
      throw new UnauthorizedException('account unavailable');
    }
    if (!user) user = await this.createMember(phone, bi);

    // Device binding: if this fingerprint is a bound, non-revoked device for the user, add the 'device' factor.
    let deviceId: string | null = null;
    const assurance = ['otp'];
    if (deviceFingerprint) {
      const d = await this.db.tx((c) => c.query<{ id: string }>(
        'SELECT id FROM devices WHERE user_id=$1 AND fingerprint_hash=$2 AND revoked_at IS NULL',
        [user.id, sha256Hex(deviceFingerprint)]), { userId: user.id });
      if (d.rows[0]) { deviceId = d.rows[0].id; assurance.push('device'); }
    }
    const s = await this.sessions.create(user.id, assurance, deviceId);
    await this.db.query('UPDATE users SET last_login_at=now() WHERE id=$1', [user.id]);
    const roles = (await this.sessions.activeRoles(user.id)).map((r) => r.role);
    await this.audit.record({ actorUserId: user.id, action: 'auth.otp.verified', outcome: 'success', resourceType: 'session', resourceId: s.sessionId });
    return {
      token: s.token, expiresAt: s.expiresAt, roles, assurance,
      stepUpRequired: Object.fromEntries(roles.map((r) => [r, missingFactors(r, assurance)])) as Record<Role, string[]>,
    };
  }

  private async createMember(phone: string, bi: string): Promise<{ id: string; status: string }> {
    return this.db.tx(async (c) => {
      const u = await c.query<{ id: string }>(
        'INSERT INTO users(phone_blind_index, phone_enc) VALUES ($1,$2) ON CONFLICT (phone_blind_index) DO UPDATE SET phone_blind_index=EXCLUDED.phone_blind_index RETURNING id',
        [bi, this.crypto.encrypt(phone, 'users.phone')]);
      await c.query(`INSERT INTO role_assignments(user_id, role) VALUES ($1,'member') ON CONFLICT DO NOTHING`, [u.rows[0].id]);
      await this.audit.record({ actorUserId: u.rows[0].id, actorRole: 'member', action: 'auth.user.created', outcome: 'success', resourceType: 'user', resourceId: u.rows[0].id }, c);
      return { id: u.rows[0].id, status: 'active' };
    });
  }

  // ------------------------------------------------------------------ PIN
  async setPin(p: Principal, pin: string): Promise<void> {
    const problem = validatePinPolicy(pin);
    if (problem) throw new BadRequestException(problem);
    // Changing a PIN needs a fresh OTP-backed session; if one already exists, require the old PIN proof.
    const [u] = await this.db.query<{ pin_hash: string | null }>('SELECT pin_hash FROM users WHERE id=$1', [p.userId]);
    if (u.pin_hash && !p.assurance.includes('pin')) throw new UnauthorizedException('current PIN verification required');
    await this.db.query('UPDATE users SET pin_hash=$2, pin_failed_count=0, pin_locked_until=NULL WHERE id=$1', [p.userId, await hashPin(pin)]);
    await this.sessions.addAssurance(p.sessionId, 'pin');
    await this.audit.record({ actorUserId: p.userId, action: 'auth.pin.set', outcome: 'success' });
  }

  async verifyPinFactor(p: Principal, pin: string): Promise<void> {
    const [u] = await this.db.query<{ pin_hash: string | null; pin_failed_count: number; locked: boolean }>(
      'SELECT pin_hash, pin_failed_count, (pin_locked_until IS NOT NULL AND pin_locked_until > now()) AS locked FROM users WHERE id=$1', [p.userId]);
    if (!u?.pin_hash) throw new UnauthorizedException('PIN not set');
    if (u.locked) {
      await this.audit.record({ actorUserId: p.userId, action: 'auth.pin.locked', outcome: 'denied' });
      throw new HttpException('PIN locked', HttpStatus.LOCKED);
    }
    if (!(await verifyPin(pin, u.pin_hash))) {
      const [r] = await this.db.query<{ pin_failed_count: number }>(
        `UPDATE users SET pin_failed_count = pin_failed_count + 1,
           pin_locked_until = CASE WHEN pin_failed_count + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE pin_locked_until END
         WHERE id=$1 RETURNING pin_failed_count`, [p.userId, PIN_MAX_FAILURES, PIN_LOCK_MINUTES]);
      await this.audit.record({ actorUserId: p.userId, action: 'auth.pin.failed', outcome: 'denied', metadata: { failures: r.pin_failed_count } });
      throw new UnauthorizedException('incorrect PIN');
    }
    await this.db.query('UPDATE users SET pin_failed_count=0, pin_locked_until=NULL WHERE id=$1', [p.userId]);
    await this.sessions.addAssurance(p.sessionId, 'pin');
  }

  // ------------------------------------------------------------------ TOTP (MFA)
  /**
   * First-time MFA secrets are PROVISIONED out of band (administrator or onboarding tool), never self-served
   * from a phone-code-only session: otherwise anyone who takes over the phone number (SIM swap) could attach
   * their own authenticator to a staff account and defeat MFA (finding F-43). Self-service here is rotation
   * only, and requires a session that already proved MFA.
   */
  async provisionTotp(userId: string): Promise<{ secret: string; otpauthUri: string }> {
    const secret = generateTotpSecret();
    await this.db.query('UPDATE users SET totp_secret_enc=$2, totp_enrolled_at=NULL WHERE id=$1', [userId, this.crypto.encrypt(secret, `totp:${userId}`)]);
    await this.audit.record({ actorUserId: userId, action: 'auth.mfa.provisioned', outcome: 'success', resourceType: 'user', resourceId: userId });
    return { secret, otpauthUri: otpauthUri(secret, userId) };
  }

  async enrolTotp(p: Principal): Promise<{ secret: string; otpauthUri: string }> {
    if (!p.assurance.includes('mfa')) {
      await this.audit.record({ actorUserId: p.userId, action: 'auth.mfa.self_enrol_refused', outcome: 'denied' });
      throw new UnauthorizedException('MFA is set up for you by an administrator');
    }
    return this.provisionTotp(p.userId);
  }

  async verifyTotpFactor(p: Principal, code: string): Promise<void> {
    const [u] = await this.db.query<{ totp_secret_enc: Buffer | null }>('SELECT totp_secret_enc FROM users WHERE id=$1', [p.userId]);
    if (!u?.totp_secret_enc) throw new UnauthorizedException('MFA not enrolled');
    const secret = this.crypto.decrypt(u.totp_secret_enc, `totp:${p.userId}`);
    if (!verifyTotp(secret, code)) {
      await this.audit.record({ actorUserId: p.userId, action: 'auth.mfa.failed', outcome: 'denied' });
      throw new UnauthorizedException('invalid MFA code');
    }
    await this.db.query('UPDATE users SET totp_enrolled_at = COALESCE(totp_enrolled_at, now()) WHERE id=$1', [p.userId]);
    await this.sessions.addAssurance(p.sessionId, 'mfa');
    // MVP stand-in for the hardware key (F-91): off unless SYSADMIN_AUTH=totp_mvp; recorded in the audit trail.
    const sysadminStandIn = this.env.SYSADMIN_AUTH === 'totp_mvp' && p.roles.includes('system_admin' as Role);
    if (sysadminStandIn) await this.sessions.addAssurance(p.sessionId, 'hardware_key');
    await this.audit.record({ actorUserId: p.userId, action: 'auth.mfa.verified', outcome: 'success', ...(sysadminStandIn ? { metadata: { sysadminStandIn: true } } : {}) });
  }

  // ------------------------------------------------------------------ devices and sessions
  /** Binds the caller's device (one active device per user; previous device and its sessions are revoked). */
  async bindDevice(p: Principal, fingerprint: string, label?: string): Promise<string> {
    if (!p.assurance.includes('pin')) throw new UnauthorizedException('PIN verification required to bind a device');
    const fp = sha256Hex(fingerprint);
    const id = await this.db.tx(async (c) => {
      await c.query('UPDATE devices SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL AND fingerprint_hash <> $2', [p.userId, fp]);
      const r = await c.query<{ id: string }>(
        `INSERT INTO devices(user_id, fingerprint_hash, label) VALUES ($1,$2,$3)
         ON CONFLICT (user_id, fingerprint_hash) DO UPDATE SET revoked_at=NULL, bound_at=now() RETURNING id`, [p.userId, fp, label ?? null]);
      return r.rows[0].id;
    }, { userId: p.userId });
    await this.sessions.addAssurance(p.sessionId, 'device');
    await this.audit.record({ actorUserId: p.userId, action: 'auth.device.bound', outcome: 'success', resourceType: 'device', resourceId: id });
    return id;
  }

  async revokeDevice(userId: string, deviceId: string, by: { userId: string; role: string }): Promise<void> {
    await this.db.tx(async (c) => {
      await c.query('UPDATE devices SET revoked_at=now() WHERE id=$1 AND user_id=$2', [deviceId, userId]);
      await c.query(`UPDATE sessions SET revoked_at=now(), revoked_reason='device_revoked' WHERE device_id=$1 AND revoked_at IS NULL`, [deviceId]);
      await this.audit.record({ actorUserId: by.userId, actorRole: by.role, action: 'auth.device.revoked', outcome: 'success', resourceType: 'device', resourceId: deviceId }, c);
    }, { userId });
  }

  async switchRole(p: Principal, role: Role): Promise<void> {
    if (!p.roles.includes(role)) {
      await this.audit.record({ actorUserId: p.userId, action: 'auth.role.switch', outcome: 'denied', metadata: { role } });
      throw new UnauthorizedException('role not assigned');
    }
    await this.sessions.switchRole(p.sessionId, role);
    await this.audit.record({ actorUserId: p.userId, actorRole: role, action: 'auth.role.switch', outcome: 'success', metadata: { role } });
  }

  async logout(p: Principal): Promise<void> {
    await this.sessions.revoke(p.sessionId, 'logout');
    await this.audit.record({ actorUserId: p.userId, action: 'auth.logout', outcome: 'success' });
  }
}
