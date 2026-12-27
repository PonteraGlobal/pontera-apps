import placeholder from './plan-rules.placeholder-v0.json';

/**
 * Deterministic, versioned eligibility rules (SDS 5 "Eligibility and benefits"; IF acceptance "Membership and cover").
 * Pure functions: same rules + same inputs always give the same decision, so decisions are reproducible.
 * Dates are calendar dates (YYYY-MM-DD, Africa/Lagos calendar day) to avoid timezone drift.
 *
 * The shipped rule set is a PLACEHOLDER (D-03). It is never presented as approved: every decision carries
 * rulesVersion and rulesStatus. Benefit limits, refund amounts and contribution allocation are NOT here:
 * the supplied text gave no values for them.
 */
export type BenefitCategory = 'general_illness' | 'pre_existing' | 'specific_treatment' | 'maternity' | 'accident';
export type Urgency = 'emergency' | 'non_emergency';

export interface RuleSet {
  version: string;
  status: 'placeholder' | 'approved';
  waitingDays: Record<BenefitCategory, number>;
  graceDays: number;
  reinstatementDays: number;
  /** "Non emergency services MAY be restricted where permitted": a plan switch, placeholder = true. */
  restrictNonEmergencyInGrace: boolean;
  /** "Waiting periods MAY apply anew" after reinstatement: ambiguous, placeholder = true (finding F-37). */
  waitingResetOnReinstatement: boolean;
  dependants: { childMaxAge: number; childMaxAgeFullTimeEducation: number };
}

export const PLACEHOLDER_RULES = placeholder as RuleSet;

export interface Policy {
  commencementDate: string;  // activation date
  paidThrough: string;       // last day covered by paid premium (inclusive)
  reinstatedOn?: string;     // set only after the INSURER approved a reinstatement
}

export type CoverStatus = 'not_started' | 'active' | 'grace' | 'lapsed_reinstatable' | 'lapsed';

export interface CoverDecision {
  status: CoverStatus;
  graceEndsOn: string;
  reinstatementEndsOn: string;
  rulesVersion: string;
  rulesStatus: RuleSet['status'];
}

export type ReasonCode =
  | 'POLICY_NOT_STARTED' | 'WAITING_PERIOD' | 'GRACE_NON_EMERGENCY_RESTRICTED' | 'LAPSED'
  | 'LAPSED_REINSTATEMENT_NEEDS_INSURER_APPROVAL' | 'OK' | 'OK_IN_GRACE_EMERGENCY'
  | 'DEPENDANT_NOT_ENROLLED' | 'DEPENDANT_NOT_YET_ACTIVE' | 'DEPENDANT_UNVERIFIED' | 'DEPENDANT_OVER_AGE'
  | 'DEPENDANT_RELATIONSHIP_NOT_ELIGIBLE' | 'DEPENDANT_OK';

export interface BenefitDecision {
  allowed: boolean;
  reason: ReasonCode;
  /** Earliest date the benefit becomes available when blocked only by a waiting period. */
  availableFrom?: string;
  cover: CoverDecision;
  category: BenefitCategory;
  urgency: Urgency;
  asOf: string;
}

const DAY = 86_400_000;
function dayNumber(iso: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) throw new Error(`invalid date "${iso}", expected YYYY-MM-DD`);
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  if (new Date(t).toISOString().slice(0, 10) !== iso) throw new Error(`invalid calendar date "${iso}"`);
  return t / DAY;
}
const fromDay = (n: number): string => new Date(n * DAY).toISOString().slice(0, 10);
export const addDays = (iso: string, n: number): string => fromDay(dayNumber(iso) + n);

export function evaluateCover(rules: RuleSet, policy: Policy, asOf: string): CoverDecision {
  const paidThrough = dayNumber(policy.paidThrough);
  if (paidThrough < dayNumber(policy.commencementDate)) throw new Error('paidThrough is before commencementDate');
  const graceEnd = paidThrough + rules.graceDays;
  const reinstEnd = graceEnd + rules.reinstatementDays;
  const d = dayNumber(asOf);
  let status: CoverStatus;
  if (d < dayNumber(policy.commencementDate)) status = 'not_started';
  else if (d <= paidThrough) status = 'active';
  else if (d <= graceEnd) status = 'grace';
  else if (d <= reinstEnd) status = 'lapsed_reinstatable';
  else status = 'lapsed';
  return {
    status, graceEndsOn: fromDay(graceEnd), reinstatementEndsOn: fromDay(reinstEnd),
    rulesVersion: rules.version, rulesStatus: rules.status,
  };
}

/** Is this member entitled to this benefit category on `asOf`? Classification of a condition (for example
 *  "pre-existing") is a clinical/insurer judgement and is supplied by the caller, never inferred here. */
export function evaluateBenefit(
  rules: RuleSet, policy: Policy, asOf: string, req: { category: BenefitCategory; urgency: Urgency },
): BenefitDecision {
  const cover = evaluateCover(rules, policy, asOf);
  const base = { cover, category: req.category, urgency: req.urgency, asOf };
  const deny = (reason: ReasonCode, availableFrom?: string): BenefitDecision => ({ allowed: false, reason, availableFrom, ...base });

  if (cover.status === 'not_started') return deny('POLICY_NOT_STARTED');
  if (cover.status === 'lapsed') return deny('LAPSED');
  if (cover.status === 'lapsed_reinstatable') return deny('LAPSED_REINSTATEMENT_NEEDS_INSURER_APPROVAL');

  // Waiting period: accidents have none. Anchor moves to the reinstatement date only if the rule says so.
  const days = rules.waitingDays[req.category];
  const anchor = policy.reinstatedOn && rules.waitingResetOnReinstatement ? policy.reinstatedOn : policy.commencementDate;
  const availableFrom = addDays(anchor, days);
  if (days > 0 && dayNumber(asOf) < dayNumber(availableFrom)) return deny('WAITING_PERIOD', availableFrom);

  if (cover.status === 'grace') {
    if (req.urgency === 'emergency') return { allowed: true, reason: 'OK_IN_GRACE_EMERGENCY', ...base };
    if (rules.restrictNonEmergencyInGrace) return deny('GRACE_NON_EMERGENCY_RESTRICTED');
  }
  return { allowed: true, reason: 'OK', ...base };
}

export interface Dependant {
  relationship: 'spouse' | 'child' | 'other';
  dateOfBirth: string;
  inFullTimeEducation: boolean;
  /** Spouse legally recognised / eligibility verified by an authorised person. */
  verified: boolean;
  enrolledOn?: string;
  activatedOn?: string;
}

export interface DependantDecision { eligible: boolean; reason: ReasonCode; rulesVersion: string; rulesStatus: RuleSet['status'] }

/** Completed years of age on `asOf`. */
export function ageOn(dateOfBirth: string, asOf: string): number {
  const [by, bm, bd] = dateOfBirth.split('-').map(Number);
  const [ay, am, ad] = asOf.split('-').map(Number);
  dayNumber(dateOfBirth); dayNumber(asOf);
  return ay - by - (am < bm || (am === bm && ad < bd) ? 1 : 0);
}

/**
 * Child age limit: "up to 18, or 25 if in full-time education". Interpreted as eligible while the completed
 * age is BELOW the limit (until the 18th / 25th birthday). Inclusive reading would add a year: finding F-37.
 */
export function evaluateDependant(rules: RuleSet, dep: Dependant, asOf: string): DependantDecision {
  const meta = { rulesVersion: rules.version, rulesStatus: rules.status };
  const no = (reason: ReasonCode): DependantDecision => ({ eligible: false, reason, ...meta });
  if (dep.relationship === 'other') return no('DEPENDANT_RELATIONSHIP_NOT_ELIGIBLE');
  if (!dep.verified) return no('DEPENDANT_UNVERIFIED');
  if (dep.relationship === 'child') {
    const limit = dep.inFullTimeEducation ? rules.dependants.childMaxAgeFullTimeEducation : rules.dependants.childMaxAge;
    if (ageOn(dep.dateOfBirth, asOf) >= limit) return no('DEPENDANT_OVER_AGE');
  }
  if (!dep.enrolledOn) return no('DEPENDANT_NOT_ENROLLED');
  if (!dep.activatedOn || dayNumber(asOf) < dayNumber(dep.activatedOn)) return no('DEPENDANT_NOT_YET_ACTIVE');
  return { eligible: true, reason: 'DEPENDANT_OK', ...meta };
}

/** Production guard: placeholder rules must never silently run live money or cover decisions. */
export function assertRulesApprovedForProduction(rules: RuleSet): void {
  if (rules.status !== 'approved') throw new Error(`rule set ${rules.version} is ${rules.status}, not approved for production`);
}
