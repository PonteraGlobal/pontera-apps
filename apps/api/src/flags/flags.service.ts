import { Inject, Injectable } from '@nestjs/common';
import { DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { AuditService } from '../audit/audit.service';

export type AiFeature = 'ai.intake' | 'ai.executive';

@Injectable()
export class FlagsService {
  constructor(@Inject(DB) private readonly db: Db, private readonly audit: AuditService) {}

  /** Intentionally uncached: the kill switch must take effect on the very next request. */
  async isOn(key: string): Promise<boolean> {
    const r = await this.db.query<{ enabled: boolean }>('SELECT enabled FROM feature_flags WHERE key=$1', [key]);
    return r[0]?.enabled ?? false; // unknown flag = off
  }

  /**
   * AI may run only if the master flag is on, the kill switch is off and the feature flag is on.
   * Callers fall back to rules-only intake / cached dashboards when this returns false (SDS 11.3, 11.6).
   */
  async aiAllowed(feature: AiFeature): Promise<boolean> {
    const rows = await this.db.query<{ key: string; enabled: boolean }>(
      `SELECT key, enabled FROM feature_flags WHERE key = ANY($1)`, [['ai.enabled', 'ai.kill_switch', feature]]);
    const m = new Map(rows.map((r) => [r.key, r.enabled]));
    return m.get('ai.enabled') === true && m.get('ai.kill_switch') === false && m.get(feature) === true;
  }

  async set(key: string, enabled: boolean, actor: { userId: string; role: string }, reason: string): Promise<void> {
    if (!reason || reason.trim().length < 5) throw new Error('a reason is required to change a flag');
    await this.db.tx(async (c) => {
      const r = await c.query('UPDATE feature_flags SET enabled=$2, updated_by=$3, updated_at=now(), reason=$4 WHERE key=$1',
        [key, enabled, actor.userId, reason]);
      if (!r.rowCount) throw new Error(`unknown flag ${key}`);
      await this.audit.record({
        actorUserId: actor.userId, actorRole: actor.role, action: 'flag.changed',
        resourceType: 'feature_flag', resourceId: key, outcome: 'success', metadata: { enabled, reason },
      }, c);
    }, { userId: actor.userId });
  }
}
