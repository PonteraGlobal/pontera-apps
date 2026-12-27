import { randomBytes } from 'crypto';
import { Writable } from 'stream';
import { base32Encode, totpAt, verifyTotp, generateTotpSecret } from '../src/auth/totp';
import { hashPin, validatePinPolicy, verifyPin } from '../src/auth/pin';
import { normalizeNgPhone } from '../src/auth/phone';
import { FieldCrypto } from '../src/common/crypto';
import { redactPhi, redactString } from '../src/common/redact';
import { createLogger } from '../src/common/logger';
import { loadEnv } from '../src/config/env';

const k = () => randomBytes(32).toString('base64');

describe('TOTP (RFC 6238)', () => {
  // RFC 6238 Appendix B vectors (SHA1, secret = ASCII "12345678901234567890"); 6-digit = last 6 of the 8-digit value
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  it.each([[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037']])(
    'T=%d -> %s', (t, code) => expect(totpAt(secret, t * 1000)).toBe(code));
  it('accepts +/-1 step, rejects +/-2 steps', () => {
    const now = 1_700_000_000_000;
    expect(verifyTotp(secret, totpAt(secret, now - 30000), now)).toBe(true);
    expect(verifyTotp(secret, totpAt(secret, now + 30000), now)).toBe(true);
    expect(verifyTotp(secret, totpAt(secret, now - 90000), now)).toBe(false);
  });
  it('rejects malformed codes', () => {
    for (const c of ['', '12345', '1234567', 'abcdef']) expect(verifyTotp(secret, c)).toBe(false);
  });
  it('generates distinct base32 secrets', () => expect(generateTotpSecret()).not.toBe(generateTotpSecret()));
});

describe('PIN', () => {
  it.each(['12345', '1234567', 'abcdef', '111111', '123456', '654321', ''])('rejects %p', (p) =>
    expect(validatePinPolicy(p)).not.toBeNull());
  it('accepts a non-trivial 6 digit PIN', () => expect(validatePinPolicy('482915')).toBeNull());
  it('hashes with a random salt and verifies', async () => {
    const a = await hashPin('482915'), b = await hashPin('482915');
    expect(a).not.toBe(b);
    expect(a).not.toContain('482915');
    expect(await verifyPin('482915', a)).toBe(true);
    expect(await verifyPin('482916', a)).toBe(false);
  });
  it('rejects a hash in an unknown format', async () => expect(await verifyPin('482915', 'plain$x')).toBe(false));
});

describe('phone normalisation', () => {
  it.each([['08031234567', '+2348031234567'], ['+234 803 123 4567', '+2348031234567'], ['2348031234567', '+2348031234567'], ['0901-234-5678', '+2349012345678']])(
    '%s', (i, o) => expect(normalizeNgPhone(i)).toBe(o));
  it.each(['0803123456', '+14155550123', 'abc', '', '06031234567'])('rejects %p', (i) => expect(normalizeNgPhone(i)).toBeNull());
});

describe('FieldCrypto', () => {
  it('round-trips and is non-deterministic', () => {
    const c = new FieldCrypto(`v1:${k()}`);
    const a = c.encrypt('hello', 'ctx'), b = c.encrypt('hello', 'ctx');
    expect(a.equals(b)).toBe(false);
    expect(c.decrypt(a, 'ctx')).toBe('hello');
  });
  it('fails on wrong context (AAD), tampering, or unknown key', () => {
    const c = new FieldCrypto(`v1:${k()}`);
    const blob = c.encrypt('secret', 'ctx');
    expect(() => c.decrypt(blob, 'other')).toThrow();
    const t = Buffer.from(blob); t[t.length - 1] ^= 1;
    expect(() => c.decrypt(t, 'ctx')).toThrow();
    expect(() => new FieldCrypto(`v9:${k()}`).decrypt(blob, 'ctx')).toThrow(/unknown encryption key/);
  });
  it('supports key rotation: new key encrypts, old key still decrypts', () => {
    const k1 = k(), k2 = k();
    const old = new FieldCrypto(`v1:${k1}`).encrypt('data');
    const rotated = new FieldCrypto(`v2:${k2},v1:${k1}`);
    expect(rotated.decrypt(old)).toBe('data');
    expect(rotated.encrypt('x')[1]).toBe('v'.charCodeAt(0)); // key id begins "v2"
    expect(rotated.encrypt('x').subarray(1, 3).toString()).toBe('v2');
  });
});

describe('PHI redaction', () => {
  it('redacts sensitive keys deeply, case-insensitively', () => {
    const out = redactPhi({ ok: 1, Phone: '+2348031234567', nested: { symptoms: 'chest pain', arr: [{ NIN: '12345678901' }] }, display_name: 'A B' });
    expect(JSON.stringify(out)).not.toMatch(/2348031234567|chest pain|12345678901|A B/);
    expect(out.ok).toBe(1);
  });
  it('scrubs identifiers hiding in free text', () => {
    const s = redactString('call 08031234567 or +2348031234567, mail a.b@example.com, nin 12345678901, Bearer abc.def-ghi');
    expect(s).not.toMatch(/0803123|2348031|example\.com|12345678901|abc\.def/);
  });
  it('reduces Error objects to name + redacted message (no stack, no custom fields)', () => {
    const e = Object.assign(new Error('failed for 08031234567'), { extra: 'secret' });
    const out = redactPhi(e) as unknown as Record<string, unknown>;
    expect(Object.keys(out).sort()).toEqual(['message', 'name']);
    expect(out.message).toBe('failed for [PHONE]');
  });
  it('terminates on very deep input', () => {
    let o: Record<string, unknown> = {}; const root = o;
    for (let i = 0; i < 50; i++) { o.a = {}; o = o.a as Record<string, unknown>; }
    expect(() => redactPhi(root)).not.toThrow();
  });
  it('logger output never contains PHI', () => {
    const lines: string[] = [];
    const dest = new Writable({ write(chunk, _e, cb) { lines.push(chunk.toString()); cb(); } });
    const log = createLogger('info', dest);
    log.info({ phone: '+2348031234567', symptoms: 'severe headache', userId: 'u-1' }, 'login for 08031234567');
    log.error({ err: new Error('boom 08031234567') }, 'failed');
    const all = lines.join('');
    expect(all).not.toMatch(/2348031234567|08031234567|severe headache/);
    expect(all).toContain('u-1');
  });
});

describe('environment validation', () => {
  const good = { DATABASE_URL: 'postgres://u:p@h/db', FIELD_ENCRYPTION_KEYS: `v1:${k()}`, BLIND_INDEX_KEY: k(), OTP_HMAC_KEY: k() };
  it('accepts a valid environment', () => expect(loadEnv(good as never).PORT).toBe(3000));
  it('rejects short keys and reports names, never values', () => {
    try { loadEnv({ ...good, BLIND_INDEX_KEY: 'c2hvcnQ=' } as never); fail('should throw'); }
    catch (e) { expect((e as Error).message).toContain('BLIND_INDEX_KEY'); expect((e as Error).message).not.toContain('c2hvcnQ='); }
  });
  it('forbids the stub SMS provider in production', () => {
    expect(() => loadEnv({ ...good, NODE_ENV: 'production', SMS_PROVIDER: 'stub' } as never)).toThrow(/SMS_PROVIDER/);
  });
});
