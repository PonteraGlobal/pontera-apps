import { PoolClient } from 'pg';
import { Inject, Injectable } from '@nestjs/common';
import { DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { enqueueNotify } from '../notify/enqueue';
import { lagosToday } from '../members/members.controller';

/** Queues the gentle reminders (cover due, address still needed). Safe to run often: dedupe keys make each reminder one-time. */
@Injectable()
export class ReminderWorker {
  constructor(@Inject(DB) private readonly db: Db) {}

  async runOnce(): Promise<{ contribution: number; addressChase: number }> {
    return this.db.tx(async (c) => {
      const rows = (await c.query<{ kind: string; subject_id: string; dedupe: string }>('SELECT kind, subject_id, dedupe FROM reminders_due($1)', [lagosToday()])).rows;
      const out = { contribution: 0, addressChase: 0 };
      for (const r of rows) {
        const template = r.kind === 'contribution_due' ? 'contribution_due' : 'rx_address_chase';
        if (await this.already(c, template, r.dedupe, r.subject_id)) continue;
        await enqueueNotify(c, template, template === 'contribution_due' ? { kind: 'member', id: r.subject_id } : { kind: 'rx_member', id: r.subject_id }, r.dedupe);
        if (template === 'contribution_due') out.contribution++; else out.addressChase++;
      }
      return out;
    });
  }

  /** Already queued once for this period/prescription? Checked in the outbox so a pending send is not queued twice. */
  private async already(c: PoolClient, template: string, dedupe: string, subjectId: string): Promise<boolean> {
    const r = await c.query(
      `SELECT 1 FROM outbox_events WHERE topic='notify.requested' AND payload->>'template' = $1 AND payload->>'dedupeBase' = $2 AND payload->'audience'->>'id' = $3 LIMIT 1`,
      [template, dedupe, subjectId]);
    return (r.rowCount ?? 0) > 0;
  }
}
