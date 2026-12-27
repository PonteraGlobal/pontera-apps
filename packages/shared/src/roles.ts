/** Role catalogue: SDS v2.0 section 6.1. 18 human roles + 1 non-human identity. */
export const HUMAN_ROLES = [
  'member', 'group_admin', 'enrolment_agent', 'agent_supervisor', 'physician', 'triage_nurse',
  'medical_director', 'pharmacy', 'laboratory', 'logistics', 'support_agent', 'claims_officer',
  'finance_officer', 'network_manager', 'operations_manager', 'compliance_dpo', 'executive',
  'system_admin',
] as const;
export const ROLES = [...HUMAN_ROLES, 'ai_service'] as const;
export type Role = (typeof ROLES)[number];

/** Authentication strength required at login (SDS 6.1 "MFA" column). */
export type AuthStrength =
  | 'otp' | 'otp_pin' | 'otp_pin_device' | 'mfa' | 'mfa_hardware_key' | 'workload_identity';

export const AUTH_REQUIREMENT: Record<Role, AuthStrength> = {
  member: 'otp',
  group_admin: 'otp_pin',
  enrolment_agent: 'otp_pin_device',
  agent_supervisor: 'mfa',
  physician: 'mfa',
  triage_nurse: 'mfa',
  medical_director: 'mfa',
  pharmacy: 'mfa', // PIN-only for non-pharmacist staff is a sub-case, see finding F-24
  laboratory: 'mfa',
  logistics: 'mfa', // riders use OTP + PIN, see F-24
  support_agent: 'mfa',
  claims_officer: 'mfa',
  finance_officer: 'mfa',
  network_manager: 'mfa',
  operations_manager: 'mfa',
  compliance_dpo: 'mfa',
  executive: 'mfa',
  system_admin: 'mfa_hardware_key',
  ai_service: 'workload_identity',
};

export function isRole(v: string): v is Role {
  return (ROLES as readonly string[]).includes(v);
}

/** Authentication factors a session can accumulate. */
export type Factor = 'otp' | 'pin' | 'mfa' | 'device' | 'hardware_key' | 'workload';

export const REQUIRED_FACTORS: Record<AuthStrength, readonly Factor[]> = {
  otp: ['otp'],
  otp_pin: ['otp', 'pin'],
  otp_pin_device: ['otp', 'pin', 'device'],
  mfa: ['otp', 'mfa'], // phone OTP + TOTP second factor
  mfa_hardware_key: ['otp', 'mfa', 'hardware_key'],
  workload_identity: ['workload'],
};

/** Factors still missing for `role` given what the session already proved (empty = satisfied). */
export function missingFactors(role: Role, have: readonly string[]): Factor[] {
  return REQUIRED_FACTORS[AUTH_REQUIREMENT[role]].filter((f) => !have.includes(f));
}
