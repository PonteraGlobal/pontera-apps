import { Controller, ForbiddenException, Get, HttpCode, Inject, NotFoundException, ConflictException, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { PLACEHOLDER_RED_FLAGS } from '@pontera/shared';
import { CRYPTO, DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { FieldCrypto } from '../common/crypto';
import { AuditService } from '../audit/audit.service';
import { CurrentPrincipal, GrantedScopes, RequirePermission } from '../rbac/rbac';
import { Principal } from '../auth/session.service';

const label = (ids: string[]) => ids.map((id) => PLACEHOLDER_RED_FLAGS.rules.find((r) => r.id === id)?.label ?? id);

/** Members hold intake:read:own; the queue is for clinicians only (assigned / governance scopes). */
function requireClinical(scopes: string[]) {
  if (!scopes.some((s) => s === 'assigned' || s === 'governance')) throw new ForbiddenException('clinical queue only');
}

/**
 * Red-flag queue. "Assigned" currently means: holds an active triage nurse / physician role (the on-duty queue).
 * A duty roster and organisation scoping arrive with provider onboarding (finding F-44).
 */
@Controller('api/v1/clinical/red-flags')
export class QueueController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CRYPTO) private readonly crypto: FieldCrypto,
    private readonly audit: AuditService,
  ) {}

  /** List never includes complaint text: open items first, most urgent deadline first. */
  @Get() @RequirePermission('intake', 'read')
  async list(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[]) {
    requireClinical(scopes);
    const r = await this.db.tx((c) => c.query(
      `SELECT id, rule_ids, owner_queue, response_due_at, created_at, acknowledged_at,
              (acknowledged_at IS NULL AND response_due_at < now()) AS overdue
       FROM red_flag_events
       ORDER BY (acknowledged_at IS NULL) DESC, response_due_at ASC LIMIT 100`), { userId: p.userId });
    return {
      rules: { version: PLACEHOLDER_RED_FLAGS.version, status: PLACEHOLDER_RED_FLAGS.status },
      items: r.rows.map((x) => ({ ...x, labels: label(x.rule_ids) })),
    };
  }

  /** Reading the member's words is a clinical access: written to the audit log with clinical retention. */
  @Get(':id') @RequirePermission('intake', 'read')
  async detail(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[], @Param('id', ParseUUIDPipe) id: string) {
    requireClinical(scopes);
    return this.db.tx(async (c) => {
      const r = await c.query(
        `SELECT e.id, e.rule_ids, e.response_due_at, e.created_at, e.acknowledged_at, e.intake_id,
                i.complaint_enc, i.member_user_id, i.status,
                (e.acknowledged_at IS NULL AND e.response_due_at < now()) AS overdue
         FROM red_flag_events e JOIN intakes i ON i.id = e.intake_id WHERE e.id = $1`, [id]);
      const row = r.rows[0];
      if (!row) throw new NotFoundException();
      await this.audit.record({
        actorUserId: p.userId, actorRole: p.activeRole, action: 'redflag.read', resourceType: 'red_flag_event',
        resourceId: id, outcome: 'success', retentionClass: 'clinical_access',
      }, c);
      return {
        id: row.id, intakeId: row.intake_id, labels: label(row.rule_ids), responseDueAt: row.response_due_at,
        createdAt: row.created_at, acknowledgedAt: row.acknowledged_at, overdue: row.overdue, status: row.status,
        complaint: this.crypto.decrypt(row.complaint_enc, `intake:${row.member_user_id}`),
      };
    }, { userId: p.userId });
  }

  @Post(':id/acknowledge') @HttpCode(200) @RequirePermission('intake', 'update')
  async acknowledge(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[], @Param('id', ParseUUIDPipe) id: string) {
    requireClinical(scopes);
    return this.db.tx(async (c) => {
      const exists = await c.query('SELECT acknowledged_at FROM red_flag_events WHERE id=$1', [id]);
      if (!exists.rows[0]) throw new NotFoundException();
      if (exists.rows[0].acknowledged_at) throw new ConflictException('already acknowledged');
      const r = await c.query(
        `UPDATE red_flag_events SET acknowledged_by=$2, acknowledged_at=now()
         WHERE id=$1 AND acknowledged_at IS NULL RETURNING acknowledged_at, (acknowledged_at > response_due_at) AS late`, [id, p.userId]);
      if (!r.rows[0]) throw new ConflictException('already acknowledged');
      await this.audit.record({
        actorUserId: p.userId, actorRole: p.activeRole, action: 'redflag.acknowledged', resourceType: 'red_flag_event',
        resourceId: id, outcome: 'success', retentionClass: 'clinical_access', metadata: { late: r.rows[0].late },
      }, c);
      return { acknowledgedAt: r.rows[0].acknowledged_at, late: r.rows[0].late };
    }, { userId: p.userId });
  }
}
