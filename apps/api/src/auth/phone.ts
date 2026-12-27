/** Normalise a Nigerian mobile number to E.164 (+234XXXXXXXXXX). Returns null if not a valid NG mobile. */
export function normalizeNgPhone(input: string): string | null {
  const digits = input.replace(/[\s()-]/g, '');
  const m = digits.match(/^(?:\+?234|0)([789][01]\d{8})$/);
  return m ? `+234${m[1]}` : null;
}
