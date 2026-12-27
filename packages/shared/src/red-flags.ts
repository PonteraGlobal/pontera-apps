import placeholder from './red-flags.placeholder-v0.json';

/**
 * Deterministic red-flag screen (SDS 11.3 "Deterministic screen"). Rules are owned by the Medical Director;
 * engineering supplies only the loader. The shipped set is a PLACEHOLDER, unsigned, never presented as approved.
 *
 * Safety properties (tested):
 *  - Over-triggers by design (for example "no chest pain" still triggers): a false alarm is safer than a miss.
 *  - A NO-MATCH result never means "safe". Callers must still route to a clinician and must not reassure.
 *  - Input length is capped and patterns are simple, so matching is bounded.
 */
export interface RedFlagRule { id: string; label: string; patterns: string[] }
export interface RedFlagRuleSet {
  version: string;
  status: 'placeholder' | 'approved';
  medicalDirector: { name: string; signOff: 'pending' | 'signed' };
  responseDeadlineMinutes: number;
  emergencyGuidance: string;
  rules: RedFlagRule[];
}

export const PLACEHOLDER_RED_FLAGS = placeholder as RedFlagRuleSet;
export const MAX_SCREEN_CHARS = 4000;

export interface ScreenResult {
  flagged: boolean;
  matchedRuleIds: string[];
  rulesVersion: string;
  rulesStatus: RedFlagRuleSet['status'];
  truncated: boolean;
}

const compiled = new WeakMap<RedFlagRuleSet, { id: string; res: RegExp[] }[]>();
function compile(rs: RedFlagRuleSet) {
  let c = compiled.get(rs);
  if (!c) { c = rs.rules.map((r) => ({ id: r.id, res: r.patterns.map((p) => new RegExp(p, 'i')) })); compiled.set(rs, c); }
  return c;
}

export function normaliseForScreen(text: string): string {
  return text.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();
}

export function screenText(rs: RedFlagRuleSet, text: string): ScreenResult {
  const truncated = text.length > MAX_SCREEN_CHARS;
  const t = normaliseForScreen(text.slice(0, MAX_SCREEN_CHARS));
  const matched = compile(rs).filter((r) => r.res.some((re) => re.test(t))).map((r) => r.id);
  return { flagged: matched.length > 0, matchedRuleIds: matched, rulesVersion: rs.version, rulesStatus: rs.status, truncated };
}
