import { Inject, Injectable } from '@nestjs/common';
import { DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { AuditService } from '../audit/audit.service';

/** Review window is not specified in the SDS ("within a defined period"): 72 h is an assumption [A]. */
export const BREAK_GLASS_REVIEW_HOURS = 72;

@Injectable()
export class BreakGlassService {
  constructor(@Inject(DB) private readonly db: Db, private readonly audit: AuditService) {}

  /**
   * Emergency access outside normal assignment (SDS 6.2). Requires a reason, writes a clinical-retention
   * audit event, and queues a DPO notification via the transactional outbox. It grants nothing by itself:
   * the clinical module must check for an open event for (actor, resource) before allowing the read.
   */
  async open(actor: { userId: string; role: string }, resourceType: string, resourceId: string, reason: string): Promise<string> {
    if (!reason || reason.trim().length < 10) throw new Error('break-glass requires a stated reason (10+ chars)');
    return this.db.tx(async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO break_glass_events(actor_user_id, resource_type, resource_id, reason, review_due_at)
         VALUES ($1,$2,$3,$4, now() + make_interval(hours => $5)) RETURNING id`,
        [actor.userId, resourceType, resourceId, reason.trim(), BREAK_GLASS_REVIEW_HOURS]);
      const id = r.rows[0].id;
      await this.audit.record({
        actorUserId: actor.userId, actorRole: actor.role, action: 'breakglass.opened', resourceType, resourceId,
        outcome: 'success', retentionClass: 'clinical_access', metadata: { breakGlassId: id },
      }, c);
      await c.query(`INSERT INTO outbox_events(topic, payload) VALUES ('dpo.break_glass_opened', $1::jsonb)`,
        [JSON.stringify({ breakGlassId: id, reviewDueHours: BREAK_GLASS_REVIEW_HOURS })]);
      return id;
    }, { userId: actor.userId });
  }

  async review(id: string, reviewer: { userId: string; role: string }): Promise<void> {
    await this.db.tx(async (c) => {
      // CHECK constraint also forbids self-review at the database level.
      const r = await c.query(`UPDATE break_glass_events SET reviewed_by=$2, reviewed_at=now()
                               WHERE id=$1 AND reviewed_at IS NULL`, [id, reviewer.userId]);
      if (!r.rowCount) throw new Error('break-glass event not found or already reviewed');
      await this.audit.record({
        actorUserId: reviewer.userId, actorRole: reviewer.role, action: 'breakglass.reviewed',
        resourceType: 'break_glass_event', resourceId: id, outcome: 'success', retentionClass: 'clinical_access',
      }, c);
    }, { userId: reviewer.userId });
  }

  async hasOpenAccess(userId: string, resourceType: string, resourceId: string): Promise<boolean> {
    const r = await this.db.query(
      `SELECT 1 FROM break_glass_events WHERE actor_user_id=$1 AND resource_type=$2 AND resource_id=$3
       AND created_at > now() - interval '24 hours'`, [userId, resourceType, resourceId]);
    return r.length > 0;
  }
}
