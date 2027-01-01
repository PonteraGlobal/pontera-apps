import { EnrolmentService } from '../enrolment/enrolment.service';
import { BadRequestException, Body, Controller, Get, HttpCode, Inject, Post } from '@nestjs/common';
import { z } from 'zod';
import { MAX_SCREEN_CHARS, PLACEHOLDER_RED_FLAGS, screenText } from '@pontera/shared';
import { CRYPTO, DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { FieldCrypto } from '../common/crypto';
import { AuditService } from '../audit/audit.service';
import { CurrentPrincipal, RequirePermission } from '../rbac/rbac';
import { Principal } from '../auth/session.service';

const RULES = PLACEHOLDER_RED_FLAGS;
const body = z.object({ complaint: z.string().trim().min(3).max(MAX_SCREEN_CHARS), dependantId: z.string().uuid().optional() });

/**
 * Rules-only intake (IF Step 7: "deliver the rules-only intake first"). No AI is involved.
 * The response NEVER tells the member they are fine: a clinician always reviews, and emergency guidance
 * is shown every time.
 */
@Controller('api/v1/intakes')
export class IntakeController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CRYPTO) private readonly crypto: FieldCrypto,
    private readonly audit: AuditService,
    private readonly consent: EnrolmentService,
  ) {}

  @Post() @HttpCode(201) @RequirePermission('intake', 'create')
  async create(@CurrentPrincipal() p: Principal, @Body() raw: unknown) {
    const parsed = body.safeParse(raw);
    if (!parsed.success) throw new BadRequestException('complaint is required (3 to 4000 characters)');
    await this.consent.requireConsent(p.userId, 'care_delivery', 'Please agree to Pontera using your health information for your care before you describe a problem.');
    const screen = screenText(RULES, parsed.data.complaint);
    const status = screen.flagged ? 'red_flag_escalated' : 'awaiting_clinician_review';

    const id = await this.db.tx(async (c) => {
      // Asking for care on a dependant's behalf: the dependant must be the caller's own, active (row-level security lets a guardian see only their own).
      if (parsed.data.dependantId) {
        const dep = await c.query(`SELECT 1 FROM dependants WHERE id=$1 AND status='active'`, [parsed.data.dependantId]);
        if (!dep.rowCount) throw new BadRequestException('that dependant is not on your family list');
      }
      const ins = await c.query<{ id: string }>(
        `INSERT INTO intakes(member_user_id, complaint_enc, status, screen_rules_version, screen_rules_status, red_flag_rule_ids, dependant_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [p.userId, this.crypto.encrypt(parsed.data.complaint, `intake:${p.userId}`), status, screen.rulesVersion, screen.rulesStatus, screen.matchedRuleIds, parsed.data.dependantId ?? null]);
      const intakeId = ins.rows[0].id;
      if (screen.flagged) {
        await c.query(
          `INSERT INTO red_flag_events(intake_id, rule_ids, response_due_at) VALUES ($1,$2, now() + make_interval(mins => $3))`,
          [intakeId, screen.matchedRuleIds, RULES.responseDeadlineMinutes]);
        // Outbox payload carries ids only: no complaint text, no PHI (SDS 7.3).
        await c.query(`INSERT INTO outbox_events(topic, payload) VALUES ('clinical.red_flag_raised', $1::jsonb)`,
          [JSON.stringify({ intakeId, ruleIds: screen.matchedRuleIds, dueInMinutes: RULES.responseDeadlineMinutes })]);
      }
      await this.audit.record({
        actorUserId: p.userId, actorRole: p.activeRole, action: screen.flagged ? 'intake.red_flag' : 'intake.created',
        resourceType: 'intake', resourceId: intakeId, outcome: 'success', retentionClass: 'clinical_access',
        metadata: { ruleIds: screen.matchedRuleIds, rulesVersion: screen.rulesVersion, forDependant: !!parsed.data.dependantId },
      }, c);
      return intakeId;
    }, { userId: p.userId });

    return {
      id, status, redFlag: screen.flagged,
      redFlagLabels: RULES.rules.filter((r) => screen.matchedRuleIds.includes(r.id)).map((r) => r.label),
      guidance: RULES.emergencyGuidance,
      message: screen.flagged
        ? 'We have alerted the on-duty clinician. Please follow the emergency guidance above.'
        : 'Thank you. A clinician will review what you wrote. If your symptoms get worse or you think this is an emergency, follow the emergency guidance above.',
      rules: { version: RULES.version, status: RULES.status, signOff: RULES.medicalDirector.signOff },
    };
  }

  @Get() @RequirePermission('intake', 'read')
  async mine(@CurrentPrincipal() p: Principal) {
    const r = await this.db.tx((c) => c.query(
      `SELECT id, status, created_at FROM intakes WHERE member_user_id=$1 ORDER BY created_at DESC LIMIT 20`, [p.userId]), { userId: p.userId });
    return { items: r.rows };
  }
}
