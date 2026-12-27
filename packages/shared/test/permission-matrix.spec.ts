import {
  ROLES, HUMAN_ROLES, AUTH_REQUIREMENT, allGrants, can, evaluate, scopesFor, assertMakerChecker,
  PERMISSION_DOMAINS, PERMISSION_ACTIONS, Role, Domain, Action, matrixBasis, missingFactors,
} from '../src';

/**
 * Expected SDS 6.3 cells, transcribed independently of the JSON matrix.
 * Each listed (role, domain, action) must grant exactly these scopes; the "no extra grants" test
 * below fails if the JSON grants anything in the SDS columns that is not listed here.
 */
type Exp = Partial<Record<Domain, Partial<Record<Action, string[]>>>>;
const SDS_COLUMNS: Domain[] = ['member_data', 'clinical', 'prescription', 'lab', 'ledger', 'claims', 'audit'];
const EXPECT: Partial<Record<Role, Exp>> = {
  member: {
    member_data: { read: ['own'], update: ['own'] }, clinical: { read: ['own'] },
    prescription: { read: ['own'] }, lab: { read: ['own'] }, ledger: { read: ['own'] },
  },
  enrolment_agent: {
    member_data: { create: ['own_batch'], read: ['own_batch'] },
    ledger: { create: ['own_batch'], read: ['own_batch'] },
  },
  physician: {
    member_data: { read: ['assigned'] },
    clinical: { create: ['assigned'], read: ['assigned'], update: ['assigned'] },
    prescription: { create: ['assigned'], read: ['assigned'] },
    lab: { create: ['referral'], read: ['assigned'] },
  },
  triage_nurse: { member_data: { read: ['assigned'] }, clinical: { read: ['assigned'], update: ['assigned'] } },
  medical_director: {
    member_data: { read: ['masked'] }, clinical: { read: ['governance'] },
    prescription: { read: ['governance'] }, lab: { read: ['governance'] }, audit: { read: ['clinical'] },
  },
  pharmacy: { prescription: { read: ['token'], dispense: ['token'] }, claims: { create: ['events'] } },
  laboratory: {
    claims: { create: ['events'] },
    lab: { read: ['org_referral'], create: ['results'], update: ['results'] },
  },
  support_agent: { member_data: { read: ['masked'] }, ledger: { read: ['masked'] } },
  claims_officer: {
    member_data: { read: ['masked'] }, clinical: { read: ['evidence'] },
    claims: { read: ['in_limit'], approve: ['in_limit'] },
  },
  finance_officer: {
    member_data: { read: ['masked'] },
    ledger: { read: ['any'], create: ['settlement_prepare'], approve: ['maker_checker'] },
    claims: { read: ['any'] },
  },
  compliance_dpo: { member_data: { read: ['dsr'] }, audit: { read: ['any'] } },
  executive: { ledger: { read: ['aggregate'] }, claims: { read: ['aggregate'] } },
  system_admin: { audit: { read: ['technical'] } },
};

describe('permission matrix', () => {
  it('has 18 human roles plus the AI service identity, each with an auth requirement', () => {
    expect(HUMAN_ROLES).toHaveLength(18);
    expect(ROLES).toHaveLength(19);
    for (const r of ROLES) expect(AUTH_REQUIREMENT[r]).toBeDefined();
  });

  // Exhaustive: every (role x SDS column x action) cell is asserted, granted or denied.
  const rows = Object.keys(EXPECT) as Role[];
  describe.each(rows)('SDS 6.3 row: %s', (role) => {
    for (const domain of SDS_COLUMNS) {
      for (const action of PERMISSION_ACTIONS) {
        const want = EXPECT[role]?.[domain]?.[action] ?? [];
        it(`${domain}.${action} -> [${want.join(',')}]`, () => {
          expect([...scopesFor(role, domain, action)].sort()).toEqual([...want].sort());
        });
      }
    }
  });

  it('denies by default with no roles', () => {
    expect(can([], 'clinical', 'read')).toBe(false);
    expect(evaluate([], 'ledger', 'approve')).toEqual([]);
  });

  it('every grant references a known domain and action (no typos in the JSON)', () => {
    for (const g of allGrants()) {
      expect(PERMISSION_DOMAINS).toContain(g.domain);
      expect(PERMISSION_ACTIONS).toContain(g.action);
      expect(g.scopes.length).toBeGreaterThan(0);
    }
  });

  it('flags derived rows so they can be approved (F-23)', () => {
    const derived = ROLES.filter((r) => matrixBasis(r) === 'derived').sort();
    expect(derived).toEqual(['agent_supervisor', 'group_admin', 'network_manager', 'operations_manager']);
  });

  describe('separation-of-duties invariants (SDS 6.2, Decision Brief safeguards)', () => {
    const clinicalDomains: Domain[] = ['clinical', 'prescription', 'lab'];

    it('system_admin has no clinical, member, ledger or claims access and cannot approve payments', () => {
      for (const d of [...clinicalDomains, 'member_data', 'ledger', 'claims'] as Domain[])
        for (const a of PERMISSION_ACTIONS) expect(scopesFor('system_admin', d, a)).toEqual([]);
    });

    it('executive holds only aggregate scopes and nothing on clinical or member data', () => {
      for (const g of allGrants().filter((x) => x.role === 'executive')) {
        expect(clinicalDomains).not.toContain(g.domain);
        expect(g.domain).not.toBe('member_data');
        for (const s of g.scopes) expect(s).toBe('aggregate');
      }
    });

    it('AI service identity: aggregate metrics read and draft create only', () => {
      const g = allGrants().filter((x) => x.role === 'ai_service')
        .map((x) => `${x.domain}.${x.action}:${x.scopes}`).sort();
      expect(g).toEqual(['ai_governance.create:draft', 'metrics.read:aggregate']);
    });

    it('only finance_officer approves ledger actions; clinical roles have no ledger access', () => {
      expect(ROLES.filter((r) => scopesFor(r, 'ledger', 'approve').includes('maker_checker')))
        .toEqual(['finance_officer']);
      for (const r of ['physician', 'triage_nurse', 'medical_director', 'pharmacy', 'laboratory'] as Role[])
        for (const a of PERMISSION_ACTIONS) expect(scopesFor(r, 'ledger', a)).toEqual([]);
    });

    it('group_admin never sees clinical data', () => {
      for (const d of clinicalDomains)
        for (const a of PERMISSION_ACTIONS) expect(scopesFor('group_admin', d, a)).toEqual([]);
    });

    it('only pharmacy dispenses, and only via token', () => {
      expect(ROLES.filter((r) => scopesFor(r, 'prescription', 'dispense').length)).toEqual(['pharmacy']);
      expect(scopesFor('pharmacy', 'prescription', 'read')).toEqual(['token']);
    });

    it('only the Medical Director approves clinical rules or AI safety', () => {
      expect(ROLES.filter((r) => scopesFor(r, 'ai_governance', 'approve').some((s) => s === 'rules' || s === 'ai_safety')))
        .toEqual(['medical_director']);
    });

    it('full audit read is compliance only; system_admin is technical only', () => {
      expect(ROLES.filter((r) => scopesFor(r, 'audit', 'read').includes('any'))).toEqual(['compliance_dpo']);
      expect(scopesFor('system_admin', 'audit', 'read')).toEqual(['technical']);
    });

    it('there is no delete action anywhere in the matrix', () => {
      expect(PERMISSION_ACTIONS as readonly string[]).not.toContain('delete');
    });

    it('nobody except the Medical Director and system admin can flip the AI kill switch', () => {
      expect(ROLES.filter((r) => scopesFor(r, 'ai_governance', 'configure').includes('kill_switch')).sort())
        .toEqual(['medical_director', 'system_admin']);
    });
  });

  describe('maker-checker', () => {
    it('rejects same preparer and approver', () => expect(() => assertMakerChecker('u1', 'u1')).toThrow());
    it('rejects missing identity', () => expect(() => assertMakerChecker('', 'u1')).toThrow());
    it('accepts different people', () => expect(() => assertMakerChecker('u1', 'u2')).not.toThrow());
  });

  it('multi-role union does not widen beyond the union of each role', () => {
    expect(can(['member', 'enrolment_agent'], 'member_data', 'create', 'own_batch')).toBe(true);
    expect(can(['member', 'enrolment_agent'], 'clinical', 'update')).toBe(false);
  });

  describe('authentication assurance per role (SDS 6.1 MFA column)', () => {
    it('member needs OTP only', () => expect(missingFactors('member', ['otp'])).toEqual([]));
    it('agent needs OTP + PIN + bound device', () => {
      expect(missingFactors('enrolment_agent', ['otp'])).toEqual(['pin', 'device']);
      expect(missingFactors('enrolment_agent', ['otp', 'pin', 'device'])).toEqual([]);
    });
    it('physician needs OTP + MFA; a PIN does not substitute', () => {
      expect(missingFactors('physician', ['otp', 'pin'])).toEqual(['mfa']);
    });
    it('system_admin additionally needs a hardware key', () => {
      expect(missingFactors('system_admin', ['otp', 'mfa'])).toEqual(['hardware_key']);
    });
    it('every role has a defined requirement', () => {
      for (const r of ROLES) expect(Array.isArray(missingFactors(r, []))).toBe(true);
    });
  });
});
