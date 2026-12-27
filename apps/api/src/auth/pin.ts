import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'crypto';
import { promisify } from 'util';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const N = 16384, R = 8, P = 1, LEN = 32;

/**
 * PIN policy [A, to be approved]: exactly 6 digits, no all-same digits, no straight runs.
 * Brute force is bounded by lockout (UserService/AuthService), not by the PIN space alone.
 */
export function validatePinPolicy(pin: string): string | null {
  if (!/^\d{6}$/.test(pin)) return 'PIN must be exactly 6 digits';
  if (/^(\d)\1{5}$/.test(pin)) return 'PIN is too simple';
  const d = [...pin].map(Number);
  const asc = d.every((v, i) => i === 0 || v === d[i - 1] + 1);
  const desc = d.every((v, i) => i === 0 || v === d[i - 1] - 1);
  if (asc || desc) return 'PIN is too simple';
  return null;
}

export async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16);
  const h = await scrypt(pin, salt, LEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${h.toString('base64')}`;
}

export async function verifyPin(pin: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const h = await scrypt(pin, Buffer.from(salt, 'base64'), LEN, { N: +n, r: +r, p: +p });
  const exp = Buffer.from(hash, 'base64');
  return h.length === exp.length && timingSafeEqual(h, exp);
}
