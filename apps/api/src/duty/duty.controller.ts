import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Inject, Post } from '@nestjs/common';
import { z } from 'zod';
import { CRYPTO, DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { FieldCrypto } from '../common/crypto';
import { AuditService } from '../audit/audit.service';
import { CurrentPrincipal, GrantedScopes, RequirePermission } from '../rbac/rbac';
import { Principal } from '../auth/session.service';
import { LicenceService } from '../clinical/licence.controller';

const DUTY_ROLES = ['triage_nurse', 'physician'];
/** Benchmark-based defaults (F-90): shifts up to 12 hours, at least 2 people per role so one person never carries the line alone. Owner sign-off pending. */
export const DUTY_RULES = { maxShiftHours: 12, minOnDuty: 2 } as const;

const PLAN_AHEAD_DAYS = 14;

/** Who is on duty. Clinicians set their own shifts (up to 24 hours each); the Medical Director sees who is on duty. Placeholder rules: F-44, F-90. */
@Controller('api/v1/clinical/duty')
export class DutyController {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CRYPTO) private readonly crypto: FieldCrypto, private readonly audit: AuditService, private readonly licences: LicenceService) {}

  private role(p: Principal): string {
    if (!p.activeRole || !DUTY_ROLES.includes(p.activeRole)) throw new ForbiddenException('triage nurses and physicians only');
    return p.activeRole;
  }

  @Get('me') @RequirePermission('clinical', 'read')
  async mine(@CurrentPrincipal() p: Principal) {
    this.role(p);
    const r = await this.db.tx((c) => c.query<{ id: string; starts_at: string; ends_at: string }>(
      `SELECT id, starts_at, ends_at FROM duty_shifts WHERE user_id=$1 AND ends_at > now() AND ended_early_at IS NULL ORDER BY starts_at LIMIT 5`, [p.userId]), { userId: p.userId });
    const now = Date.now();
    const current = r.rows.find((s) => new Date(s.starts_at).getTime() <= now);
    const upcoming = r.rows.filter((x) => new Date(x.starts_at).getTime() > now).map((x) => ({ id: x.id, from: x.starts_at, until: x.ends_at }));
    return { onDuty: !!current, until: current?.ends_at ?? null, upcoming };
  }

  @Post('start') @HttpCode(200) @RequirePermission('clinical', 'update')
  async start(@CurrentPrincipal() p: Principal, @Body() raw: unknown) {
    const role = this.role(p);
    await this.licences.assertOk(p.userId, role as 'physician' | 'triage_nurse');   // no licence in date, no duty
    const b = z.object({ hours: z.number().int().min(1).max(DUTY_RULES.maxShiftHours), startsAt: z.string().datetime().optional() }).safeParse(raw);
    if (!b.success) throw new BadRequestException(`hours must be a whole number from 1 to ${DUTY_RULES.maxShiftHours}; startsAt, if given, must be a date and time`);
    const startMs = b.data.startsAt ? new Date(b.data.startsAt).getTime() : Date.now();
    if (startMs > Date.now() + 60_000) return this.plan(p, role, startMs, b.data.hours);   // a future shift: planned in advance
    return this.db.tx(async (c) => {
      await c.query(`UPDATE duty_shifts SET ended_early_at = now() WHERE user_id=$1 AND ended_early_at IS NULL AND starts_at <= now() AND ends_at > now()`, [p.userId]);   // one shift at a time
      const r = await c.query<{ ends_at: string }>(`INSERT INTO duty_shifts(user_id, role, ends_at) VALUES ($1,$2, now() + make_interval(hours => $3)) RETURNING ends_at`, [p.userId, role, b.data.hours]);
      await this.audit.record({ actorUserId: p.userId, actorRole: role, action: 'duty.started', resourceType: 'duty', outcome: 'success', metadata: { hours: b.data.hours } }, c);
      return { onDuty: true, until: r.rows[0].ends_at };
    }, { userId: p.userId });
  }

  /** Plan a shift ahead (up to PLAN_AHEAD_DAYS days). It never ends the shift you are on now, and may not overlap another planned one. */
  private async plan(p: Principal, role: string, startMs: number, hours: number) {
    if (startMs > Date.now() + PLAN_AHEAD_DAYS * 86_400_000) throw new BadRequestException(`shifts can be planned up to ${PLAN_AHEAD_DAYS} days ahead`);
    return this.db.tx(async (c) => {
      const clash = await c.query(`SELECT 1 FROM duty_shifts WHERE user_id=$1 AND ended_early_at IS NULL AND ends_at > $2::timestamptz AND starts_at < $2::timestamptz + make_interval(hours => $3)`, [p.userId, new Date(startMs).toISOString(), hours]);
      if (clash.rowCount) throw new BadRequestException('that overlaps a shift you already have');
      const r = await c.query<{ id: string; ends_at: string }>(`INSERT INTO duty_shifts(user_id, role, starts_at, ends_at) VALUES ($1,$2,$3::timestamptz, $3::timestamptz + make_interval(hours => $4)) RETURNING id, ends_at`, [p.userId, role, new Date(startMs).toISOString(), hours]);
      await this.audit.record({ actorUserId: p.userId, actorRole: role, action: 'duty.planned', resourceType: 'duty', outcome: 'success', metadata: { hours } }, c);
      return { planned: true, id: r.rows[0].id, from: new Date(startMs).toISOString(), until: r.rows[0].ends_at };
    }, { userId: p.userId });
  }

  @Post('cancel-planned') @HttpCode(200) @RequirePermission('clinical', 'update')
  async cancelPlanned(@CurrentPrincipal() p: Principal, @Body() raw: unknown) {
    const role = this.role(p);
    const b = z.object({ id: z.string().uuid() }).safeParse(raw);
    if (!b.success) throw new BadRequestException('id required');
    const n = await this.db.tx(async (c) => {
      const r = await c.query(`UPDATE duty_shifts SET ended_early_at = now() WHERE id=$1 AND user_id=$2 AND ended_early_at IS NULL AND starts_at > now()`, [b.data.id, p.userId]);
      if (r.rowCount) await this.audit.record({ actorUserId: p.userId, actorRole: role, action: 'duty.plan_cancelled', resourceType: 'duty', outcome: 'success' }, c);
      return r.rowCount ?? 0;
    }, { userId: p.userId });
    if (!n) throw new BadRequestException('no such planned shift');
    return { cancelled: true };
  }

  @Post('end') @HttpCode(200) @RequirePermission('clinical', 'update')
  async end(@CurrentPrincipal() p: Principal) {
    const role = this.role(p);
    await this.db.tx(async (c) => {
      await c.query(`UPDATE duty_shifts SET ended_early_at = now() WHERE user_id=$1 AND ended_early_at IS NULL AND starts_at <= now() AND ends_at > now()`, [p.userId]);
      await this.audit.record({ actorUserId: p.userId, actorRole: role, action: 'duty.ended', resourceType: 'duty', outcome: 'success' }, c);
    }, { userId: p.userId });
    return { onDuty: false, until: null };
  }

  /** The Medical Director sees who is on duty now (masked phone). */
  @Get('roster') @RequirePermission('clinical', 'read')
  async roster(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[]) {
    if (!scopes.includes('governance')) throw new ForbiddenException('Medical Director only');
    const r = await this.db.tx((c) => c.query<{ role: string; starts_at: string; ends_at: string; phone_enc: Buffer }>('SELECT * FROM duty_roster()'), { userId: p.userId });
    const items = r.rows.map((x) => { let phone = '••••'; try { phone = `•••• ${this.crypto.decrypt(x.phone_enc, 'users.phone').slice(-4)}`; } catch { /* unreadable: show nothing useful */ } return { role: x.role, from: x.starts_at, until: x.ends_at, phone }; });
    const count = (role: string) => items.filter((i) => i.role === role).length;
    return {
      items,
      uncovered: DUTY_ROLES.filter((role) => count(role) === 0),
      thin: DUTY_ROLES.filter((role) => count(role) > 0 && count(role) < DUTY_RULES.minOnDuty),   // on duty, but fewer than the suggested minimum
      minOnDuty: DUTY_RULES.minOnDuty,
    };
  }
}
