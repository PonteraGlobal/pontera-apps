import { Controller, Get, Inject, InternalServerErrorException } from '@nestjs/common';
import {
  BenefitCategory, PLACEHOLDER_RULES, Policy, RuleSet, evaluateBenefit, evaluateCover, missingFactors, Role,
} from '@pontera/shared';
import { DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { AuthenticatedOnly, CurrentPrincipal, GrantedScopes, RequirePermission } from '../rbac/rbac';
import { Principal } from '../auth/session.service';

const CATEGORIES: BenefitCategory[] = ['general_illness', 'pre_existing', 'specific_treatment', 'maternity', 'accident'];

/** Calendar day in Africa/Lagos (UTC+1, no DST). Eligibility uses calendar dates, not instants. */
export const lagosToday = (now = Date.now()): string => new Date(now + 3_600_000).toISOString().slice(0, 10);

/** Rule sets are looked up by the version stored on the policy. Only known versions are accepted. */
export function rulesForVersion(version: string): RuleSet {
  if (version === PLACEHOLDER_RULES.version) return PLACEHOLDER_RULES;
  throw new InternalServerErrorException(`unknown rule set version ${version}`);
}

@Controller('api/v1')
export class MembersController {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** Who am I, which roles, and what each role still needs before it can be used. */
  @Get('me') @AuthenticatedOnly()
  async me(@CurrentPrincipal() p: Principal) {
    const [u] = await this.db.query<{ mfa: boolean }>('SELECT (totp_enrolled_at IS NOT NULL OR totp_secret_enc IS NOT NULL) AS mfa FROM users WHERE id=$1', [p.userId]);
    return {
      mfaProvisioned: u?.mfa ?? false,
      userId: p.userId, roles: p.roles, activeRole: p.activeRole, assurance: p.assurance,
      stepUpRequired: Object.fromEntries(p.roles.map((r: Role) => [r, missingFactors(r, p.assurance)])),
    };
  }

  /** A member's own cover status, computed by the deterministic rules engine for today (Lagos). */
  @Get('members/me/cover') @RequirePermission('member_data', 'read')
  async cover(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[]) {
    if (!scopes.includes('own')) return { policy: null };
    const rows = await this.db.tx((c) => c.query<{
      rules_version: string; commencement_date: string; paid_through: string; reinstated_on: string | null;
    }>(`SELECT rules_version, to_char(commencement_date,'YYYY-MM-DD') AS commencement_date,
               to_char(paid_through,'YYYY-MM-DD') AS paid_through, to_char(reinstated_on,'YYYY-MM-DD') AS reinstated_on
        FROM policies WHERE member_user_id = $1`, [p.userId]), { userId: p.userId });
    const row = rows.rows[0];
    if (!row) return { policy: null, message: 'No policy yet. Cover starts only after a verified payment.' };

    const rules = rulesForVersion(row.rules_version);
    const policy: Policy = { commencementDate: row.commencement_date, paidThrough: row.paid_through, reinstatedOn: row.reinstated_on ?? undefined };
    const asOf = lagosToday();
    const cover = evaluateCover(rules, policy, asOf);
    return {
      policy, asOf, cover,
      benefits: CATEGORIES.map((category) => {
        const d = evaluateBenefit(rules, policy, asOf, { category, urgency: 'non_emergency' });
        return { category, allowed: d.allowed, reason: d.reason, availableFrom: d.availableFrom ?? null };
      }),
      rules: { version: rules.version, status: rules.status },
    };
  }
}
