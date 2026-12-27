import { Inject, Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { redactPhi } from '../common/redact';

export interface AuditInput {
  actorUserId?: string | null;
  actorRole?: string | null;
  action: string;                       // e.g. 'auth.otp.verified', 'rbac.denied', 'flag.changed'
  resourceType?: string;
  resourceId?: string;
  outcome: 'success' | 'denied' | 'error';
  correlationId?: string;
  /** Reads of clinical records use 'clinical_access' so they follow clinical retention (F-06). */
  retentionClass?: 'standard' | 'clinical_access';
  metadata?: Record<string, unknown>;   // never PHI; redacted defensively
}

@Injectable()
export class AuditService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** Pass a client to write the audit row in the same transaction as the action it records. */
  async record(e: AuditInput, client?: PoolClient): Promise<void> {
    const sql = `INSERT INTO audit_events
      (actor_user_id, actor_role, action, resource_type, resource_id, outcome, correlation_id, retention_class, metadata)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`;
    const params = [
      e.actorUserId ?? null, e.actorRole ?? null, e.action, e.resourceType ?? null, e.resourceId ?? null,
      e.outcome, e.correlationId ?? null, e.retentionClass ?? 'standard', JSON.stringify(redactPhi(e.metadata ?? {})),
    ];
    if (client) await client.query(sql, params);
    else await this.db.query(sql, params);
  }

  /** null = chain intact; otherwise the first tampered sequence number. */
  async verifyChain(): Promise<number | null> {
    const [r] = await this.db.query<{ v: string | null }>('SELECT audit_verify_chain() AS v');
    return r.v === null ? null : Number(r.v);
  }
}
