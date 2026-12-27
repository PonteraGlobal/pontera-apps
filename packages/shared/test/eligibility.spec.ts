import {
  PLACEHOLDER_RULES as R, RuleSet, Policy, evaluateCover, evaluateBenefit, evaluateDependant, ageOn, addDays,
  assertRulesApprovedForProduction, BenefitCategory, Dependant,
} from '../src';

// Synthetic dates only. Policy starts 2027-01-01 and is paid through 2027-12-31.
const P: Policy = { commencementDate: '2027-01-01', paidThrough: '2027-12-31' };
const ok = (cat: BenefitCategory, asOf: string, urgency: 'emergency' | 'non_emergency' = 'non_emergency', p = P, rules = R) =>
  evaluateBenefit(rules, p, asOf, { category: cat, urgency });

describe('placeholder rule set', () => {
  it('is labelled placeholder and refused for production', () => {
    expect(R.status).toBe('placeholder');
    expect(() => assertRulesApprovedForProduction(R)).toThrow(/not approved/);
    expect(() => assertRulesApprovedForProduction({ ...R, status: 'approved' })).not.toThrow();
  });
  it('carries the sponsor-supplied values', () => {
    expect(R.waitingDays).toEqual({ general_illness: 30, pre_existing: 180, specific_treatment: 90, maternity: 270, accident: 0 });
    expect([R.graceDays, R.reinstatementDays]).toEqual([30, 30]);
  });
});

describe('waiting periods', () => {
  it.each([['general_illness', 30], ['pre_existing', 180], ['specific_treatment', 90], ['maternity', 270]] as [BenefitCategory, number][])(
    '%s: blocked the day before, available on day %d', (cat, days) => {
      const from = addDays(P.commencementDate, days);
      const before = ok(cat, addDays(from, -1));
      expect(before).toMatchObject({ allowed: false, reason: 'WAITING_PERIOD', availableFrom: from });
      expect(ok(cat, from).allowed).toBe(true);
    });
  it('accidents have no waiting period: covered from activation day', () => {
    expect(ok('accident', '2027-01-01').allowed).toBe(true);
  });
  it('nothing is available before the policy starts, not even accidents', () => {
    expect(ok('accident', '2026-12-31')).toMatchObject({ allowed: false, reason: 'POLICY_NOT_STARTED' });
  });
  it('emergency does not bypass a waiting period (not stated in the rules; flagged F-37)', () => {
    expect(ok('general_illness', '2027-01-10', 'emergency')).toMatchObject({ allowed: false, reason: 'WAITING_PERIOD' });
  });
});

describe('cover status, grace, lapse and reinstatement', () => {
  const status = (d: string) => evaluateCover(R, P, d).status;
  it('boundaries', () => {
    expect(status('2027-12-31')).toBe('active');
    expect(status('2028-01-01')).toBe('grace');           // first day after paid-through
    expect(status('2028-01-30')).toBe('grace');           // paidThrough + 30
    expect(status('2028-01-31')).toBe('lapsed_reinstatable');
    expect(status('2028-02-29')).toBe('lapsed_reinstatable'); // grace end + 30 (2028 is a leap year)
    expect(status('2028-03-01')).toBe('lapsed');
  });
  it('reports grace and reinstatement end dates', () => {
    const c = evaluateCover(R, P, '2027-06-01');
    expect([c.graceEndsOn, c.reinstatementEndsOn]).toEqual(['2028-01-30', '2028-02-29']);
  });
  it('emergency treatment is allowed in grace; non-emergency is restricted when the plan says so', () => {
    expect(ok('accident', '2028-01-10', 'emergency')).toMatchObject({ allowed: true, reason: 'OK_IN_GRACE_EMERGENCY' });
    expect(ok('general_illness', '2028-01-10')).toMatchObject({ allowed: false, reason: 'GRACE_NON_EMERGENCY_RESTRICTED' });
    const permissive: RuleSet = { ...R, restrictNonEmergencyInGrace: false };
    expect(ok('general_illness', '2028-01-10', 'non_emergency', P, permissive).allowed).toBe(true);
  });
  it('a lapsed policy gets nothing, and a reinstatable one needs insurer approval (never auto-granted)', () => {
    expect(ok('accident', '2028-02-10', 'emergency')).toMatchObject({ allowed: false, reason: 'LAPSED_REINSTATEMENT_NEEDS_INSURER_APPROVAL' });
    expect(ok('accident', '2028-06-01', 'emergency')).toMatchObject({ allowed: false, reason: 'LAPSED' });
  });
  it('after insurer-approved reinstatement, waiting periods restart when the rule says so', () => {
    const reinstated: Policy = { commencementDate: '2027-01-01', paidThrough: '2028-12-31', reinstatedOn: '2028-02-10' };
    expect(ok('general_illness', '2028-03-01', 'non_emergency', reinstated)).toMatchObject({ allowed: false, reason: 'WAITING_PERIOD', availableFrom: '2028-03-11' });
    expect(ok('general_illness', '2028-03-11', 'non_emergency', reinstated).allowed).toBe(true);
    const keep: RuleSet = { ...R, waitingResetOnReinstatement: false };
    expect(ok('general_illness', '2028-03-01', 'non_emergency', reinstated, keep).allowed).toBe(true);
  });
  it('rejects impossible inputs', () => {
    expect(() => evaluateCover(R, { commencementDate: '2027-01-01', paidThrough: '2026-01-01' }, '2027-02-01')).toThrow();
    expect(() => evaluateCover(R, P, '2027-02-30')).toThrow(/invalid/);
    expect(() => evaluateCover(R, P, '01/02/2027')).toThrow(/invalid/);
  });
  it('handles leap-year dates', () => {
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2027-02-28', 1)).toBe('2027-03-01');
  });
  it('is deterministic: identical inputs give identical decisions and every decision names its rules', () => {
    const a = ok('maternity', '2027-10-01'), b = ok('maternity', '2027-10-01');
    expect(a).toEqual(b);
    expect(a.cover).toMatchObject({ rulesVersion: 'placeholder-v0', rulesStatus: 'placeholder' });
  });
  it('does not mutate its inputs', () => {
    const p = { ...P }; const r = JSON.stringify(R);
    ok('general_illness', '2027-03-01', 'non_emergency', p);
    expect(p).toEqual(P); expect(JSON.stringify(R)).toBe(r);
  });
});

describe('dependants', () => {
  const asOf = '2027-06-01';
  const child = (dob: string, edu = false, extra: Partial<Dependant> = {}): Dependant => ({
    relationship: 'child', dateOfBirth: dob, inFullTimeEducation: edu, verified: true,
    enrolledOn: '2027-01-01', activatedOn: '2027-01-01', ...extra,
  });
  it('age computed in completed years', () => {
    expect(ageOn('2009-06-02', '2027-06-01')).toBe(17);
    expect(ageOn('2009-06-01', '2027-06-01')).toBe(18);
    expect(ageOn('2008-02-29', '2027-02-28')).toBe(18);
  });
  it('child eligible until the 18th birthday; at 18 only with full-time education (until 25)', () => {
    expect(evaluateDependant(R, child('2009-06-02'), asOf).eligible).toBe(true);   // 17
    expect(evaluateDependant(R, child('2009-06-01'), asOf)).toMatchObject({ eligible: false, reason: 'DEPENDANT_OVER_AGE' }); // 18
    expect(evaluateDependant(R, child('2009-06-01', true), asOf).eligible).toBe(true);
    expect(evaluateDependant(R, child('2002-06-02', true), asOf).eligible).toBe(true);   // 24
    expect(evaluateDependant(R, child('2002-06-01', true), asOf).reason).toBe('DEPENDANT_OVER_AGE'); // 25
  });
  it('must be verified, enrolled and activated; cannot use benefits before activation', () => {
    expect(evaluateDependant(R, child('2015-01-01', false, { verified: false }), asOf).reason).toBe('DEPENDANT_UNVERIFIED');
    expect(evaluateDependant(R, child('2015-01-01', false, { enrolledOn: undefined }), asOf).reason).toBe('DEPENDANT_NOT_ENROLLED');
    expect(evaluateDependant(R, child('2015-01-01', false, { activatedOn: undefined }), asOf).reason).toBe('DEPENDANT_NOT_YET_ACTIVE');
    expect(evaluateDependant(R, child('2015-01-01', false, { activatedOn: '2027-07-01' }), asOf).reason).toBe('DEPENDANT_NOT_YET_ACTIVE');
    expect(evaluateDependant(R, child('2015-01-01', false, { activatedOn: '2027-06-01' }), asOf).eligible).toBe(true);
  });
  it('spouse has no age test but needs verification; other relatives are never eligible', () => {
    const spouse: Dependant = { relationship: 'spouse', dateOfBirth: '1980-01-01', inFullTimeEducation: false, verified: true, enrolledOn: '2027-01-01', activatedOn: '2027-01-01' };
    expect(evaluateDependant(R, spouse, asOf).eligible).toBe(true);
    expect(evaluateDependant(R, { ...spouse, verified: false }, asOf).reason).toBe('DEPENDANT_UNVERIFIED');
    expect(evaluateDependant(R, { ...spouse, relationship: 'other' }, asOf).reason).toBe('DEPENDANT_RELATIONSHIP_NOT_ELIGIBLE');
  });
});
