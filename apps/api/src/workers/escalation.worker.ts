import { Inject, Injectable } from '@nestjs/common';
import { DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { AuditService } from '../audit/audit.service';
import { NotificationService } from '../notify/notification.service';

/** Repeat interval and cap are assumptions [A] pending Medical Director approval (D-04, finding F-45). */
export const ESCALATION_REPEAT_MINUTES = 15;
export const ESCALATION_MAX_REPEATS = 12;

/**
 * SDS 11.5: "Red-flag unactioned past deadline: page the named queue owner and Medical Director."
 * Pages the nurses AND the Medical Director when a case passes its deadline, then repeats until it is acknowledged.
 * Needs no signed-in user: it uses two narrow database functions that expose ids only (migration 004).
 */
@Injectable()
export class EscalationWorker {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly notifications: NotificationService,
    private readonly audit: AuditService,
  ) {}

  async runOnce(): Promise<{ escalated: number; unreachable: number }> {
    const claimed = await this.db.query<{ id: string; escalation_count: number }>(
      'SELECT id, escalation_count FROM worker_claim_overdue_red_flags($1, $2)', [ESCALATION_REPEAT_MINUTES, ESCALATION_MAX_REPEATS]);
    const out = { escalated: 0, unreachable: 0 };

    for (const ev of claimed) {
      const r = await this.notifications.notify({
        roles: ['triage_nurse', 'medical_director'], template: 'red_flag_overdue',
        dedupeBase: `redflag:${ev.id}:esc${ev.escalation_count}`,
      });
      if (r.delivered === 0) {
        // Nobody reached: release the claim so the next tick tries again instead of waiting out the repeat window.
        await this.db.query('SELECT worker_unclaim_red_flag($1)', [ev.id]);
        await this.audit.record({ action: 'redflag.escalation_failed', outcome: 'error', resourceType: 'red_flag_event', resourceId: ev.id,
          metadata: { recipients: r.recipients, level: ev.escalation_count } });
        out.unreachable++;
        continue;
      }
      await this.audit.record({ action: 'redflag.escalated', outcome: 'success', resourceType: 'red_flag_event', resourceId: ev.id,
        retentionClass: 'clinical_access', metadata: { level: ev.escalation_count, recipients: r.recipients, delivered: r.delivered } });
      out.escalated++;
    }
    return out;
  }
}
