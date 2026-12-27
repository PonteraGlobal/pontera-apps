/**
 * PHI/PII redaction for logs and error reports (IF Step 5: "logging with PHI redaction";
 * SDS 4 Observability; Decision Brief: no clinical details in notifications/logs).
 * Redaction is by key name (deep) AND by value pattern, because free text can leak identifiers.
 */
export const SENSITIVE_KEYS = new Set([
  'phone', 'phonenumber', 'msisdn', 'email', 'name', 'fullname', 'firstname', 'lastname', 'displayname',
  'address', 'dob', 'dateofbirth', 'nin', 'bvn', 'nationalid', 'password', 'pin', 'otp', 'code', 'token',
  'authorization', 'cookie', 'secret', 'totpsecret', 'apikey', 'symptoms', 'complaint', 'diagnosis',
  'note', 'notes', 'clinicalnote', 'prescription', 'result', 'transcript', 'message', 'text', 'body',
  'prompt', 'completion',
]);

const PATTERNS: [RegExp, string][] = [
  [/(?:\+?234|0)[789][01]\d{8}\b/g, '[PHONE]'],                       // Nigerian mobile numbers
  [/\+\d{10,14}\b/g, '[PHONE]'],                                       // other E.164
  [/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, '[EMAIL]'],
  [/\b\d{11}\b/g, '[ID11]'],                                           // NIN / BVN are 11 digits
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [TOKEN]'],
  [/\b[A-Za-z0-9_-]{43}\b/g, '[TOKEN]'],                               // 32-byte base64url opaque tokens
];

export function redactString(s: string): string {
  return PATTERNS.reduce((acc, [re, rep]) => acc.replace(re, rep), s);
}

export function redactPhi<T>(value: T, depth = 0): T {
  if (depth > 8) return '[TRUNCATED]' as unknown as T;
  if (typeof value === 'string') return redactString(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactPhi(v, depth + 1)) as unknown as T;
  if (value && typeof value === 'object') {
    if (value instanceof Error) {
      return { name: value.name, message: redactString(value.message) } as unknown as T;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEYS.has(k.toLowerCase().replace(/[_-]/g, '')) ? '[REDACTED]' : redactPhi(v, depth + 1);
    }
    return out as T;
  }
  return value;
}
