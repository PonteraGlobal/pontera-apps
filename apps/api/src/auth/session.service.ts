import { Inject, Injectable } from '@nestjs/common';
import { Role, isRole } from '@pontera/shared';
import { DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { newOpaqueToken, sha256Hex } from '../common/crypto';

export interface Principal {
  userId: string;
  sessionId: string;
  roles: Role[];
  activeRole: Role | null;
  assurance: string[];
  deviceId: string | null;
  organisations: Partial<Record<Role, string | null>>;
}

const SHARED_DEVICE_ROLES: Role[] = ['enrolment_agent', 'logistics', 'pharmacy'];
const ABSOLUTE_TTL_HOURS = 12;

@Injectable()
export class SessionService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async activeRoles(userId: string): Promise<{ role: Role; organisationId: string | null }[]> {
    const rows = await this.db.query<{ role: string; organisation_id: string | null }>(
      `SELECT role, organisation_id FROM role_assignments
       WHERE user_id=$1 AND revoked_at IS NULL AND valid_from <= now() AND (valid_to IS NULL OR valid_to > now())`, [userId]);
    return rows.filter((r) => isRole(r.role)).map((r) => ({ role: r.role as Role, organisationId: r.organisation_id }));
  }

  async create(userId: string, assurance: string[], deviceId: string | null): Promise<{ token: string; sessionId: string; expiresAt: Date }> {
    const roles = (await this.activeRoles(userId)).map((r) => r.role);
    // Shared phones are the norm for informal workers [A]: shorter idle timeout for those roles.
    const idle = roles.some((r) => SHARED_DEVICE_ROLES.includes(r)) ? 600 : 1800;
    const token = newOpaqueToken();
    const active = roles.length === 1 ? roles[0] : null;
    const [row] = await this.db.query<{ id: string; expires_at: Date }>(
      `INSERT INTO sessions(user_id, token_hash, device_id, active_role, assurance, idle_timeout_s, expires_at)
       VALUES ($1,$2,$3,$4,$5, $6, now() + make_interval(hours => $7)) RETURNING id, expires_at`,
      [userId, sha256Hex(token), deviceId, active, assurance, idle, ABSOLUTE_TTL_HOURS]);
    return { token, sessionId: row.id, expiresAt: row.expires_at };
  }

  async resolve(token: string): Promise<Principal | null> {
    const rows = await this.db.query<{
      id: string; user_id: string; device_id: string | null; active_role: string | null; assurance: string[];
      last_seen_at: Date; idle_timeout_s: number; expires_at: Date; revoked_at: Date | null; status: string; stale: boolean;
    }>(
      `SELECT s.*, u.status, (s.last_seen_at < now() - interval '30 seconds') AS stale
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1`, [sha256Hex(token)]);
    const s = rows[0];
    if (!s || s.revoked_at || s.status !== 'active') return null;
    const now = Date.now();
    if (s.expires_at.getTime() <= now) return null;
    if (s.last_seen_at.getTime() + s.idle_timeout_s * 1000 <= now) return null;

    if (s.stale) await this.db.query('UPDATE sessions SET last_seen_at = now() WHERE id=$1', [s.id]);
    const assigned = await this.activeRoles(s.user_id);
    const roles = assigned.map((a) => a.role);
    // A role revoked mid-session must stop working immediately.
    const activeRole = s.active_role && roles.includes(s.active_role as Role) ? (s.active_role as Role) : null;
    return {
      userId: s.user_id, sessionId: s.id, roles, activeRole, assurance: s.assurance, deviceId: s.device_id,
      organisations: Object.fromEntries(assigned.map((a) => [a.role, a.organisationId])),
    };
  }

  async addAssurance(sessionId: string, factor: string): Promise<void> {
    await this.db.query(
      `UPDATE sessions SET assurance = (SELECT ARRAY(SELECT DISTINCT unnest(assurance || $2::text))) WHERE id=$1`,
      [sessionId, factor]);
  }

  async switchRole(sessionId: string, role: Role): Promise<void> {
    await this.db.query('UPDATE sessions SET active_role=$2 WHERE id=$1', [sessionId, role]);
  }

  async revoke(sessionId: string, reason: string): Promise<void> {
    await this.db.query('UPDATE sessions SET revoked_at=now(), revoked_reason=$2 WHERE id=$1 AND revoked_at IS NULL', [sessionId, reason]);
  }

  /** Remote revocation (lost or shared phone): kills every live session for the user. */
  async revokeAllForUser(userId: string, reason: string): Promise<number> {
    const r = await this.db.pool.query(
      'UPDATE sessions SET revoked_at=now(), revoked_reason=$2 WHERE user_id=$1 AND revoked_at IS NULL', [userId, reason]);
    return r.rowCount ?? 0;
  }
}
