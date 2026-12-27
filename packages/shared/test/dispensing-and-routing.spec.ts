import {
  PLACEHOLDER_DISPENSING_POLICY as P, DispensingPolicy, PharmacyCandidate, RouteRequest, assertDispensingPolicyApprovedForProduction,
  distanceKm, evaluatePrescription, isOpen, parseDispensingPolicy, routePharmacy, validateDispensingPolicy, validPoint,
} from '../src';

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
const ok = { drugClass: 'non_controlled', prescriberRole: 'physician', daysSupply: 5, refills: 0, patientAgeYears: 30, delivery: true };

describe('dispensing policy evaluation', () => {
  it('allows an ordinary prescription and reports the downstream requirements', () => {
    const d = evaluatePrescription(P, ok);
    expect(d.allowed).toBe(true);
    expect(d.controlled).toBe(false);
    expect(d.requirements).toMatchObject({ pharmacistVerification: true, pharmacyAuthorisationRequired: false, signatureRequired: true });
    expect(d.policyStatus).toBe('placeholder');
  });

  it('allows a controlled drug only under the stringent conditions', () => {
    const d = evaluatePrescription(P, { ...ok, drugClass: 'controlled_tier_1', daysSupply: 14 });
    expect(d.allowed).toBe(true);
    expect(d.controlled).toBe(true);
    expect(d.requirements).toMatchObject({ pharmacistVerification: true, pharmacyAuthorisationRequired: true, idCheckAtHandover: true, recipientMustBePatient: true, signatureRequired: true });
  });

  it.each([
    ['too many days', { drugClass: 'controlled_tier_1', daysSupply: 15 }, 'DAYS_SUPPLY_EXCEEDS_LIMIT'],
    ['refills on a controlled drug', { drugClass: 'controlled_tier_1', refills: 1 }, 'REFILLS_NOT_PERMITTED'],
    ['under-age patient', { drugClass: 'controlled_tier_1', patientAgeYears: 17 }, 'PATIENT_BELOW_MINIMUM_AGE'],
    ['wrong prescriber role', { prescriberRole: 'triage_nurse' }, 'PRESCRIBER_NOT_PERMITTED'],
    ['delivery of a tier 2 drug', { drugClass: 'controlled_tier_2', daysSupply: 7 }, 'DELIVERY_NOT_PERMITTED'],
  ])('refuses %s', (_n, over, reason) => {
    const d = evaluatePrescription(P, { ...ok, ...over });
    expect(d.allowed).toBe(false);
    expect(d.reasons).toContain(reason);
  });

  it('allows tier 2 for collection, with second approval required', () => {
    const d = evaluatePrescription(P, { ...ok, drugClass: 'controlled_tier_2', daysSupply: 7, delivery: false });
    expect(d.allowed).toBe(true);
    expect(d.requirements.secondApproval).toBe(true);
  });

  it('fails closed on an unknown class, prototype names, and bad numbers', () => {
    for (const drugClass of ['mystery', '', 'constructor', '__proto__', 'toString']) {
      const d = evaluatePrescription(P, { ...ok, drugClass });
      expect(d).toMatchObject({ allowed: false, reasons: ['UNKNOWN_DRUG_CLASS'], controlled: true });
      expect(d.requirements.secondApproval).toBe(true);
    }
    for (const bad of [{ daysSupply: 0 }, { daysSupply: 1.5 }, { refills: -1 }, { patientAgeYears: NaN }, { daysSupply: NaN }])
      expect(evaluatePrescription(P, { ...ok, ...bad }).reasons).toEqual(['INVALID_QUANTITY']);
  });

  it('collects every reason, not only the first', () => {
    const d = evaluatePrescription(P, { drugClass: 'controlled_tier_2', prescriberRole: 'pharmacy', daysSupply: 30, refills: 2, patientAgeYears: 10, delivery: true });
    expect(d.reasons.sort()).toEqual(['DAYS_SUPPLY_EXCEEDS_LIMIT', 'DELIVERY_NOT_PERMITTED', 'PATIENT_BELOW_MINIMUM_AGE', 'PRESCRIBER_NOT_PERMITTED', 'REFILLS_NOT_PERMITTED']);
  });

  it('changing the policy data changes the outcome with no code change (law can change)', () => {
    const stricter = clone(P) as DispensingPolicy;
    stricter.version = 'v2'; stricter.classes.controlled_tier_1.allowed = false;
    expect(evaluatePrescription(stricter, { ...ok, drugClass: 'controlled_tier_1', daysSupply: 7 }).reasons).toContain('CLASS_NOT_ALLOWED');
    const looser = clone(P) as DispensingPolicy;
    looser.classes.controlled_tier_1.maxDaysSupply = 30;
    expect(evaluatePrescription(looser, { ...ok, drugClass: 'controlled_tier_1', daysSupply: 30 }).allowed).toBe(true);
    expect(evaluatePrescription(P, { ...ok, drugClass: 'controlled_tier_1', daysSupply: 30 }).allowed).toBe(false);
  });
});

describe('dispensing policy validation', () => {
  it('accepts the shipped placeholder and refuses it for production', () => {
    expect(validateDispensingPolicy(P)).toEqual([]);
    expect(() => assertDispensingPolicyApprovedForProduction(P)).toThrow(/placeholder/);
    expect(() => assertDispensingPolicyApprovedForProduction({ ...P, status: 'approved' })).not.toThrow();
  });
  it('rejects malformed documents', () => {
    for (const bad of [null, 5, [], {}, { ...P, version: 'bad version!' }, { ...P, status: 'maybe' }, { ...P, classes: {} }, { ...P, source: '' }])
      expect(validateDispensingPolicy(bad).length).toBeGreaterThan(0);
    const c = clone(P) as DispensingPolicy;
    (c.classes.non_controlled as unknown as Record<string, unknown>).maxDaysSupply = -1;
    expect(validateDispensingPolicy(c).join()).toMatch(/maxDaysSupply/);
    expect(() => parseDispensingPolicy({ nope: 1 })).toThrow(/invalid dispensing policy/);
  });
  it('never lets a controlled class skip pharmacist verification, pharmacy authorisation, or a delivery signature', () => {
    const a = clone(P) as DispensingPolicy; a.classes.controlled_tier_1.pharmacistVerification = false;
    expect(validateDispensingPolicy(a).join()).toMatch(/controlled classes must require/);
    const b = clone(P) as DispensingPolicy; b.classes.controlled_tier_1.pharmacyAuthorisationRequired = false;
    expect(validateDispensingPolicy(b).join()).toMatch(/controlled classes must require/);
    const c = clone(P) as DispensingPolicy; c.classes.controlled_tier_1.delivery.signatureRequired = false;
    expect(validateDispensingPolicy(c).join()).toMatch(/signature/);
  });
});

describe('geometry and opening hours', () => {
  it('measures distance (Ikeja to Victoria Island is about 17 km)', () => {
    const d = distanceKm({ lat: 6.6018, lon: 3.3515 }, { lat: 6.4281, lon: 3.4219 });
    expect(d).toBeGreaterThan(15); expect(d).toBeLessThan(22);
    expect(distanceKm({ lat: 6.5, lon: 3.3 }, { lat: 6.5, lon: 3.3 })).toBe(0);
  });
  it('validates points', () => {
    expect(validPoint({ lat: 6.5, lon: 3.3 })).toBe(true);
    for (const p of [{ lat: 91, lon: 0 }, { lat: 0, lon: 181 }, { lat: NaN, lon: 0 }, { lat: 0, lon: Infinity }]) expect(validPoint(p)).toBe(false);
  });
  it('knows when a pharmacy is open', () => {
    const h = { '1': [480, 1080] as [number, number], '0': null };
    expect(isOpen(h, 1, 480)).toBe(true);
    expect(isOpen(h, 1, 1079)).toBe(true);
    expect(isOpen(h, 1, 1080)).toBe(false);
    expect(isOpen(h, 0, 600)).toBe(false);
    expect(isOpen(h, 3, 600)).toBe(false);
    expect(isOpen(null, 3, 600)).toBe(true);
  });
});

describe('pharmacy routing', () => {
  const patient = { lat: 6.5, lon: 3.35 };
  const pharm = (id: string, dLat: number, over: Partial<PharmacyCandidate> = {}): PharmacyCandidate => ({
    id, location: { lat: 6.5 + dLat, lon: 3.35 }, status: 'active', licenceExpiresOn: '2027-12-31', agreementValidUntil: '2027-12-31',
    controlledAuthorisedUntil: null, hours: null, acceptsAfterHours: false, ...over,
  });
  const req = (over: Partial<RouteRequest> = {}): RouteRequest => ({
    patient, today: '2026-11-25', weekday: 3, minuteOfDay: 600, needsControlledAuthorisation: false, preferredPharmacyId: null, maxKm: 25, ...over,
  });

  describe('road distances', () => {
    it('are used when they cover every candidate, and can change the winner (a short crow-flight can be a long drive)', () => {
      const cands = [pharm('crow', 0.01), pharm('drive', 0.03)];                    // 'crow' is nearer in a straight line
      expect(routePharmacy(cands, req()).chosen?.id).toBe('crow');
      const r = routePharmacy(cands, req({ roadKm: { crow: 9.5, drive: 4.1 } }));    // but the river makes it a long way round
      expect(r.chosen).toMatchObject({ id: 'drive', distanceKm: 4.1 });
      expect(r.distanceBasis).toBe('road');
    });
    it('are ignored entirely if any eligible candidate is missing one, so the two measures are never mixed', () => {
      const r = routePharmacy([pharm('a', 0.01), pharm('b', 0.03)], req({ roadKm: { b: 1 } }));
      expect(r.distanceBasis).toBe('straight_line');
      expect(r.chosen?.id).toBe('a');
    });
    it('are ignored if a value is not a usable number', () => {
      expect(routePharmacy([pharm('a', 0.01)], req({ roadKm: { a: NaN } })).distanceBasis).toBe('straight_line');
      expect(routePharmacy([pharm('a', 0.01)], req({ roadKm: { a: -3 } })).distanceBasis).toBe('straight_line');
    });
    it('do not need a value for pharmacies already excluded for another reason, and the radius applies to road km', () => {
      const r = routePharmacy([pharm('ok', 0.01), pharm('closed', 0.02, { status: 'suspended' }), pharm('far', 0.02)], req({ roadKm: { ok: 3, far: 31 } }));
      expect(r.distanceBasis).toBe('road');
      expect(r.chosen?.id).toBe('ok');
      expect(r.excluded.find((e) => e.id === 'far')?.reasons).toEqual(['TOO_FAR']);
    });
  });
  it('chooses the nearest eligible pharmacy and lists the rest in order', () => {
    const r = routePharmacy([pharm('far', 0.1), pharm('near', 0.01), pharm('mid', 0.05)], req());
    expect(r.chosen).toMatchObject({ id: 'near', reason: 'nearest' });
    expect(r.alternatives.map((a) => a.id)).toEqual(['mid', 'far']);
    expect(r.alternatives[0].reason).toBe('next_nearest');
  });
  it('the patient preference wins when eligible, even if farther', () => {
    const r = routePharmacy([pharm('near', 0.01), pharm('mine', 0.1)], req({ preferredPharmacyId: 'mine' }));
    expect(r.chosen).toMatchObject({ id: 'mine', reason: 'patient_preference' });
    expect(r.alternatives.map((a) => a.id)).toEqual(['near']);
    expect(r.preferenceNotUsed).toBeUndefined();
  });
  it('falls back to the nearest, and says why, when the preferred pharmacy cannot be used', () => {
    const r = routePharmacy([pharm('near', 0.01), pharm('mine', 0.02, { status: 'suspended' })], req({ preferredPharmacyId: 'mine' }));
    expect(r.chosen?.id).toBe('near');
    expect(r.preferenceNotUsed).toEqual({ id: 'mine', reasons: ['NOT_ACTIVE'] });
  });
  it('treats an unknown preferred id as not usable', () => {
    const r = routePharmacy([pharm('near', 0.01)], req({ preferredPharmacyId: 'ghost' }));
    expect(r.chosen?.id).toBe('near');
    expect(r.preferenceNotUsed?.id).toBe('ghost');
  });
  it('excludes inactive, licence-expired, agreement-lapsed, closed and far pharmacies with reasons', () => {
    const r = routePharmacy([
      pharm('applied', 0.001, { status: 'applied' }),
      pharm('licence', 0.002, { licenceExpiresOn: '2026-11-24' }),
      pharm('agree', 0.003, { agreementValidUntil: '2026-01-01' }),
      pharm('noagree', 0.004, { agreementValidUntil: null }),
      pharm('closed', 0.005, { hours: { '3': [900, 1000] } }),
      pharm('remote', 5),
      pharm('good', 0.1),
    ], req());
    expect(r.chosen?.id).toBe('good');
    const why = Object.fromEntries(r.excluded.map((e) => [e.id, e.reasons]));
    expect(why).toEqual({
      applied: ['NOT_ACTIVE'], licence: ['LICENCE_EXPIRED'], agree: ['AGREEMENT_INVALID'], noagree: ['AGREEMENT_INVALID'], closed: ['CLOSED'], remote: ['TOO_FAR'],
    });
  });
  it('licence valid through today is still valid; the day after is not', () => {
    expect(routePharmacy([pharm('p', 0.01, { licenceExpiresOn: '2026-11-25' })], req()).chosen?.id).toBe('p');
    expect(routePharmacy([pharm('p', 0.01, { licenceExpiresOn: '2026-11-24' })], req()).chosen).toBeNull();
  });
  it('a pharmacy that accepts after-hours orders is not excluded when closed', () => {
    const r = routePharmacy([pharm('night', 0.01, { hours: { '3': [900, 1000] }, acceptsAfterHours: true })], req());
    expect(r.chosen?.id).toBe('night');
  });
  it('controlled drugs only go to pharmacies with a current controlled authorisation', () => {
    const list = [pharm('plain', 0.001), pharm('lapsed', 0.002, { controlledAuthorisedUntil: '2026-11-24' }), pharm('auth', 0.05, { controlledAuthorisedUntil: '2026-12-31' })];
    expect(routePharmacy(list, req({ needsControlledAuthorisation: true })).chosen?.id).toBe('auth');
    expect(routePharmacy(list, req({ needsControlledAuthorisation: false })).chosen?.id).toBe('plain');
    const r = routePharmacy(list, req({ needsControlledAuthorisation: true, preferredPharmacyId: 'plain' }));
    expect(r.chosen?.id).toBe('auth');
    expect(r.preferenceNotUsed).toEqual({ id: 'plain', reasons: ['NO_CONTROLLED_AUTHORISATION'] });
  });
  it('returns no choice when nothing is eligible, and never throws on an empty list', () => {
    expect(routePharmacy([], req())).toMatchObject({ chosen: null, alternatives: [], excluded: [] });
    expect(routePharmacy([pharm('x', 0.01, { status: 'rejected' })], req()).chosen).toBeNull();
  });
  it('is deterministic: input order and equal distances never change the answer', () => {
    const a = pharm('a', 0.02), b = pharm('b', 0.02), c = pharm('c', 0.01);
    expect(routePharmacy([a, b, c], req()).chosen?.id).toBe('c');
    expect(routePharmacy([b, a], req()).chosen?.id).toBe('a');
    expect(routePharmacy([a, b], req()).chosen?.id).toBe('a');
  });
});
