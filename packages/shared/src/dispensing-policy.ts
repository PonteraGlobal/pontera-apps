import placeholder from './dispensing-policy.placeholder-v0.json';

/**
 * Prescribing and dispensing policy, including controlled drugs (sponsor direction 2026-11-25: allowed under stringent
 * rules, and the rules must be changeable because the law can change). The policy is DATA, versioned and stored in the
 * database; changing it never needs a code change. A new version needs two independent approvers before it can be
 * active (see migration 006). The shipped set is a PLACEHOLDER and is refused in production.
 *
 * Safety properties (tested): unknown class or malformed policy denies (fail closed); a controlled class can never be
 * configured to skip pharmacist verification or pharmacy authorisation; evaluation is pure and deterministic.
 */
export interface DeliveryRule { allowed: boolean; idCheckAtHandover: boolean; signatureRequired: boolean; recipientMustBePatient: boolean }
export interface ClassRule {
  controlled: boolean;
  allowed: boolean;
  prescriberRoles: string[];
  maxDaysSupply: number;
  refillsAllowed: number;
  validityDays: number;
  minPatientAge: number;
  pharmacistVerification: boolean;
  pharmacyAuthorisationRequired: boolean;
  secondApproval: boolean;
  delivery: DeliveryRule;
}
export interface DispensingPolicy { version: string; status: 'placeholder' | 'approved'; source: string; classes: Record<string, ClassRule> }

export const PLACEHOLDER_DISPENSING_POLICY = placeholder as DispensingPolicy;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const bool = (v: unknown) => typeof v === 'boolean';
const nonNegInt = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;

/** Strict structural validation. Returns a list of problems; an empty list means the document is usable. */
export function validateDispensingPolicy(doc: unknown): string[] {
  const errs: string[] = [];
  if (!isObj(doc)) return ['policy must be an object'];
  if (typeof doc.version !== 'string' || !/^[A-Za-z0-9._-]{1,40}$/.test(doc.version)) errs.push('version must be 1-40 chars [A-Za-z0-9._-]');
  if (doc.status !== 'placeholder' && doc.status !== 'approved') errs.push('status must be placeholder or approved');
  if (typeof doc.source !== 'string' || doc.source.length < 5) errs.push('source is required');
  if (!isObj(doc.classes) || Object.keys(doc.classes).length === 0) { errs.push('classes is required'); return errs; }
  for (const [name, c] of Object.entries(doc.classes)) {
    const at = `classes.${name}`;
    if (!/^[a-z0-9_]{1,40}$/.test(name)) errs.push(`${at}: class name must be [a-z0-9_]`);
    if (!isObj(c)) { errs.push(`${at} must be an object`); continue; }
    for (const k of ['controlled', 'allowed', 'pharmacistVerification', 'pharmacyAuthorisationRequired', 'secondApproval'])
      if (!bool(c[k])) errs.push(`${at}.${k} must be boolean`);
    for (const k of ['maxDaysSupply', 'refillsAllowed', 'validityDays', 'minPatientAge'])
      if (!nonNegInt(c[k])) errs.push(`${at}.${k} must be a non-negative integer`);
    if (!Array.isArray(c.prescriberRoles) || c.prescriberRoles.some((r) => typeof r !== 'string')) errs.push(`${at}.prescriberRoles must be a string list`);
    if (!isObj(c.delivery) || !['allowed', 'idCheckAtHandover', 'signatureRequired', 'recipientMustBePatient'].every((k) => bool((c.delivery as Record<string, unknown>)[k])))
      errs.push(`${at}.delivery must have boolean allowed, idCheckAtHandover, signatureRequired, recipientMustBePatient`);
    if (c.controlled === true && (c.pharmacistVerification !== true || c.pharmacyAuthorisationRequired !== true))
      errs.push(`${at}: controlled classes must require pharmacist verification and pharmacy authorisation`);
    if (isObj(c.delivery) && c.controlled === true && c.delivery.allowed === true && c.delivery.signatureRequired !== true)
      errs.push(`${at}: controlled delivery must require a signature`);
  }
  return errs;
}

export function parseDispensingPolicy(doc: unknown): DispensingPolicy {
  const errs = validateDispensingPolicy(doc);
  if (errs.length) throw new Error(`invalid dispensing policy: ${errs.join('; ')}`);
  return doc as DispensingPolicy;
}

export function assertDispensingPolicyApprovedForProduction(p: DispensingPolicy): void {
  if (p.status !== 'approved') throw new Error(`dispensing policy ${p.version} is ${p.status}, not approved for production`);
}

export interface PrescriptionCheck {
  drugClass: string;
  prescriberRole: string;
  daysSupply: number;
  refills: number;
  patientAgeYears: number;
  /** Is the order to be delivered to an address (as opposed to collected)? */
  delivery: boolean;
}
export type DispensingReason =
  | 'UNKNOWN_DRUG_CLASS' | 'CLASS_NOT_ALLOWED' | 'PRESCRIBER_NOT_PERMITTED' | 'DAYS_SUPPLY_EXCEEDS_LIMIT' | 'REFILLS_NOT_PERMITTED'
  | 'PATIENT_BELOW_MINIMUM_AGE' | 'DELIVERY_NOT_PERMITTED' | 'INVALID_QUANTITY';
export interface DispensingDecision {
  allowed: boolean;
  reasons: DispensingReason[];
  controlled: boolean;
  /** Conditions that must hold downstream: pharmacy, courier and approval steps read these, never re-derive them. */
  requirements: {
    pharmacistVerification: boolean; pharmacyAuthorisationRequired: boolean; secondApproval: boolean;
    idCheckAtHandover: boolean; signatureRequired: boolean; recipientMustBePatient: boolean; validityDays: number;
  };
  policyVersion: string;
  policyStatus: DispensingPolicy['status'];
}

const STRICTEST = { pharmacistVerification: true, pharmacyAuthorisationRequired: true, secondApproval: true, idCheckAtHandover: true, signatureRequired: true, recipientMustBePatient: true, validityDays: 0 };

export function evaluatePrescription(policy: DispensingPolicy, req: PrescriptionCheck): DispensingDecision {
  const base = { policyVersion: policy.version, policyStatus: policy.status };
  const deny = (reasons: DispensingReason[]): DispensingDecision => ({ allowed: false, reasons, controlled: true, requirements: STRICTEST, ...base });
  if (!Number.isInteger(req.daysSupply) || req.daysSupply < 1 || !Number.isInteger(req.refills) || req.refills < 0 || !Number.isFinite(req.patientAgeYears) || req.patientAgeYears < 0)
    return deny(['INVALID_QUANTITY']);
  const c = Object.prototype.hasOwnProperty.call(policy.classes, req.drugClass) ? policy.classes[req.drugClass] : undefined;
  if (!c) return deny(['UNKNOWN_DRUG_CLASS']);                          // fail closed, and treat as controlled
  const reasons: DispensingReason[] = [];
  if (!c.allowed) reasons.push('CLASS_NOT_ALLOWED');
  if (!c.prescriberRoles.includes(req.prescriberRole)) reasons.push('PRESCRIBER_NOT_PERMITTED');
  if (req.daysSupply > c.maxDaysSupply) reasons.push('DAYS_SUPPLY_EXCEEDS_LIMIT');
  if (req.refills > c.refillsAllowed) reasons.push('REFILLS_NOT_PERMITTED');
  if (req.patientAgeYears < c.minPatientAge) reasons.push('PATIENT_BELOW_MINIMUM_AGE');
  if (req.delivery && !c.delivery.allowed) reasons.push('DELIVERY_NOT_PERMITTED');
  return {
    allowed: reasons.length === 0, reasons, controlled: c.controlled,
    requirements: {
      pharmacistVerification: c.pharmacistVerification, pharmacyAuthorisationRequired: c.pharmacyAuthorisationRequired, secondApproval: c.secondApproval,
      idCheckAtHandover: c.delivery.idCheckAtHandover, signatureRequired: c.delivery.signatureRequired, recipientMustBePatient: c.delivery.recipientMustBePatient,
      validityDays: c.validityDays,
    },
    ...base,
  };
}
