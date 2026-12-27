import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import {
  DispensingPolicy, Role, assertDispensingPolicyApprovedForProduction, missingFactors, parseDispensingPolicy, validateDispensingPolicy,
} from '@pontera/shared';
import { DB, ENV } from '../common/tokens';
import { Env } from '../config/env';
import { Db } from '../db/db.service';
import { AuditService } from '../audit/audit.service';
import { Principal } from '../auth/session.service';

@Injectable()
export class DispensingPolicyService {
  constructor(@Inject(DB) private readonly db: Db, @Inject(ENV) private readonly env: Env, private readonly audit: AuditService) {}

  /**
   * The policy prescriptions are checked against. Re-read on every use (no cache), so a newly activated version takes
   * effect immediately. In production a placeholder policy is refused outright.
   */
  async active(): Promise<DispensingPolicy> {
    const rows = await this.db.query<{ document: unknown; doc_status: string }>(`SELECT document, doc_status FROM dispensing_policy_versions WHERE state='active'`);
    if (rows.length !== 1) throw new Error('no single active dispensing policy');
    const policy = parseDispensingPolicy(rows[0].document);
    if (this.env.NODE_ENV === 'production') assertDispensingPolicyApprovedForProduction(policy);
    return policy;
  }

  async list(userId: string) {
    return this.db.tx((c) => c.query(
      `SELECT v.version, v.doc_status AS "docStatus", v.state, v.change_reason AS "changeReason", v.created_at AS "createdAt", v.activated_at AS "activatedAt",
              COALESCE((SELECT array_agg(a.approver_role ORDER BY a.approver_role) FROM dispensing_policy_approvals a WHERE a.version = v.version), '{}') AS approvals
       FROM dispensing_policy_versions v ORDER BY v.created_at DESC`).then((r) => r.rows), { userId });
  }

  async draft(userId: string, document: unknown, reason: string) {
    const errs = validateDispensingPolicy(document);
    if (errs.length) throw new BadRequestException({ message: 'invalid policy', problems: errs });
    const doc = document as DispensingPolicy;
    return this.db.tx(async (c) => {
      try {
        await c.query(`INSERT INTO dispensing_policy_versions(version, document, doc_status, change_reason, created_by) VALUES ($1,$2::jsonb,$3,$4,$5)`,
          [doc.version, JSON.stringify(doc), doc.status, reason, userId]);
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw new ConflictException('that version already exists');
        throw e;
      }
      await this.audit.record({ actorUserId: userId, actorRole: 'system_admin', action: 'policy.dispensing.drafted', resourceType: 'dispensing_policy', resourceId: doc.version, outcome: 'success', metadata: { reason } }, c);
      return { version: doc.version, state: 'draft' };
    }, { userId });
  }

  /** Only the Medical Director or the Compliance/DPO, acting in that role with full sign-in strength, and never the author. */
  async approve(p: Principal, version: string) {
    const role = p.activeRole;
    if ((role !== 'medical_director' && role !== 'compliance_dpo') || missingFactors(role as Role, p.assurance).length) throw new ForbiddenException('approval requires an authenticated Medical Director or Compliance officer');
    return this.db.tx(async (c) => {
      try { await c.query('SELECT approve_dispensing_policy($1,$2)', [version, role]); }
      catch (e) {
        const code = (e as { code?: string }).code;
        if (code === '23505') throw new ConflictException('already approved by you or by this role');
        throw new ConflictException((e as Error).message);
      }
      await this.audit.record({ actorUserId: p.userId, actorRole: role, action: 'policy.dispensing.approved', resourceType: 'dispensing_policy', resourceId: version, outcome: 'success', retentionClass: 'clinical_access' }, c);
      return { version, approvedAs: role };
    }, { userId: p.userId });
  }

  async activate(userId: string, version: string) {
    return this.db.tx(async (c) => {
      try { await c.query('SELECT activate_dispensing_policy($1)', [version]); }
      catch (e) { throw new ConflictException((e as Error).message); }
      await this.audit.record({ actorUserId: userId, actorRole: 'system_admin', action: 'policy.dispensing.activated', resourceType: 'dispensing_policy', resourceId: version, outcome: 'success', retentionClass: 'clinical_access' }, c);
      return { version, state: 'active' };
    }, { userId });
  }
}
