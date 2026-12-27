import { Inject, Injectable } from '@nestjs/common';
import { DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { AuditService } from '../audit/audit.service';
import { enqueueNotify } from '../notify/enqueue';
import { lagosToday } from '../members/members.controller';

/** Expires old unfilled prescriptions and suspends pharmacies whose licence or agreement has lapsed. Idempotent. */
@Injectable()
export class ExpiryWorker {
  constructor(@Inject(DB) private readonly db: Db, private readonly audit: AuditService) {}

  async runOnce(): Promise<{ prescriptionsExpired: number; pharmaciesSuspended: number; ordersStranded: number }> {
    return this.db.tx(async (c) => {
      const r = (await c.query<{ prescriptions_expired: number; pharmacies_suspended: number; orders_stranded: number }>(`SELECT * FROM sweep_expired($1)`, [lagosToday()])).rows[0];
      const out = { prescriptionsExpired: r.prescriptions_expired, pharmaciesSuspended: r.pharmacies_suspended, ordersStranded: r.orders_stranded };
      if (out.pharmaciesSuspended) await enqueueNotify(c, 'pharmacy_suspended', { kind: 'roles', roles: ['network_manager'] }, `sweep:${lagosToday()}:${out.pharmaciesSuspended}`);
      if (out.prescriptionsExpired || out.pharmaciesSuspended)
        await this.audit.record({ action: 'sweep.expiry', outcome: 'success', resourceType: 'system', resourceId: 'expiry-sweep', metadata: out }, c);
      return out;
    });
  }
}
