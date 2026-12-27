import { Inject, Injectable } from '@nestjs/common';
import { DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { AuditService } from '../audit/audit.service';
import { NotificationService } from '../notify/notification.service';
import { redactString } from '../common/redact';
import { TEMPLATES, TemplateKey } from '../notify/templates';
import { Audience } from '../notify/enqueue';
import { LabService } from '../labs/lab.service';
import { LogisticsService } from '../logistics/logistics.service';

export const OUTBOX_MAX_ATTEMPTS = 6;
const LEASE_SECONDS = 60;
const backoffSeconds = (attempt: number) => Math.min(30 * 2 ** (attempt - 1), 900);

interface OutboxRow { id: string; topic: string; payload: Record<string, unknown>; attempts: number }

/**
 * Transactional-outbox relay. Claim (short transaction, sets a lease) -> process (NO transaction open while calling
 * out) -> mark done. Safe with several instances (FOR UPDATE SKIP LOCKED). Delivery is at-least-once; the
 * notification dedupe key makes that safe. An event that keeps failing is dead-lettered, audited, never dropped silently.
 */
@Injectable()
export class OutboxWorker {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly notifications: NotificationService,
    private readonly audit: AuditService,
    private readonly logistics: LogisticsService,
    private readonly labs: LabService,
  ) {}

  async runOnce(batch = 20): Promise<{ claimed: number; processed: number; failed: number; dead: number }> {
    const claimed = await this.db.tx(async (c) => {
      const r = await c.query<OutboxRow>(
        `WITH due AS (
           SELECT id FROM outbox_events WHERE processed_at IS NULL AND dead_at IS NULL AND next_attempt_at <= now()
           ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
         UPDATE outbox_events o SET attempts = o.attempts + 1, next_attempt_at = now() + make_interval(secs => $2)
         FROM due WHERE o.id = due.id RETURNING o.id, o.topic, o.payload, o.attempts`, [batch, LEASE_SECONDS]);
      return r.rows;
    });

    const out = { claimed: claimed.length, processed: 0, failed: 0, dead: 0 };
    for (const ev of claimed) {
      try {
        await this.handle(ev);
        await this.db.query('UPDATE outbox_events SET processed_at = now(), last_error = NULL WHERE id=$1', [ev.id]);
        out.processed++;
      } catch (e) {
        const msg = redactString(e instanceof Error ? e.message : 'failed').slice(0, 300);
        if (ev.attempts >= OUTBOX_MAX_ATTEMPTS) {
          await this.db.query('UPDATE outbox_events SET dead_at = now(), last_error=$2 WHERE id=$1', [ev.id, msg]);
          await this.audit.record({ action: 'outbox.dead_lettered', outcome: 'error', resourceType: 'outbox_event', resourceId: String(ev.id), metadata: { topic: ev.topic, attempts: ev.attempts, error: msg } });
          out.dead++;
        } else {
          await this.db.query(`UPDATE outbox_events SET last_error=$2, next_attempt_at = now() + make_interval(secs => $3) WHERE id=$1`, [ev.id, msg, backoffSeconds(ev.attempts)]);
          out.failed++;
        }
      }
    }
    return out;
  }

  private async handle(ev: OutboxRow): Promise<void> {
    switch (ev.topic) {
      case 'clinical.red_flag_raised': return this.page(['triage_nurse'], 'red_flag_new', ev);
      case 'dpo.break_glass_opened': return this.page(['compliance_dpo'], 'break_glass_opened', ev);
      case 'logistics.delivery_requested': return this.logistics.dispatch(String(ev.payload.deliveryId));
      case 'lab.order_requested': return this.labs.dispatch(String(ev.payload.orderId));
      case 'notify.requested': return this.notifyRequested(ev);
      default: throw new Error(`no handler for topic ${ev.topic}`);
    }
  }

  private async notifyRequested(ev: OutboxRow) {
    const p = ev.payload as unknown as { template: TemplateKey; audience: Audience; dedupeBase: string };
    if (!(p.template in TEMPLATES)) throw new Error('unknown template');
    const r = await this.notifications.notifyAudience(p.audience, p.template, p.dedupeBase);
    // Nobody to tell is fine for a person-specific message (the account may be closed); it is a failure for a role page.
    if (r.recipients === 0 && p.audience.kind === 'roles') throw new Error('no recipients hold the role');
    if (r.recipients > 0 && r.delivered === 0) throw new Error('could not reach any recipient');
  }

  private async page(roles: ('triage_nurse' | 'compliance_dpo')[], template: 'red_flag_new' | 'break_glass_opened', ev: OutboxRow) {
    const r = await this.notifications.notify({ roles, template, dedupeBase: `outbox:${ev.id}` });
    // Nobody to page, or nobody could be reached: that is a failure to retry, not a success.
    if (r.recipients === 0) throw new Error('no recipients hold the role');
    if (r.delivered === 0) throw new Error('could not reach any recipient');
  }
}
