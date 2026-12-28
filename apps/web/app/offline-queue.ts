/**
 * Offline sign-up queue for enrolment agents.
 *
 * Sign-ups captured without internet are kept in this browser, ENCRYPTED (AES-GCM) with a key derived from the agent's PIN
 * (PBKDF2). The key lives only in memory, so after a reload the agent types the PIN again to unlock. Names, phone numbers and
 * ID references are never written to storage in the clear.
 *
 * Limits (finding F-94): a short PIN can be guessed offline by someone who copies the stored data, so this stops casual
 * access, not a determined attacker with the device. Sync is safe to repeat: each item has a clientRef the server de-duplicates.
 */
const STORE = 'pontera.agent.queue.v1';
const ITERATIONS = 250_000;

export interface QueuedItem { clientRef: string; savedAt: string; item: unknown; problem?: string }
interface Sealed { salt: string; iv: string; data: string }

const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b instanceof Uint8Array ? b : new Uint8Array(b))));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function read(): Sealed | null { try { const s = localStorage.getItem(STORE); return s ? (JSON.parse(s) as Sealed) : null; } catch { return null; } }
export const hasQueue = () => read() !== null;
export const clearQueue = () => { try { localStorage.removeItem(STORE); } catch { /* storage blocked */ } };

export async function keyFromPin(pin: string, salt: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations: ITERATIONS }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export interface Unlocked { key: CryptoKey; salt: Uint8Array }

/** Unlocks the stored queue with the PIN (or starts a new one). Throws 'wrong_pin' if the stored queue cannot be opened. */
export async function unlock(pin: string): Promise<{ session: Unlocked; items: QueuedItem[] }> {
  const sealed = read();
  const salt = sealed ? unb64(sealed.salt) : crypto.getRandomValues(new Uint8Array(16));
  const key = await keyFromPin(pin, salt);
  if (!sealed) return { session: { key, salt }, items: [] };
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(sealed.iv) as BufferSource }, key, unb64(sealed.data) as BufferSource);
    return { session: { key, salt }, items: JSON.parse(new TextDecoder().decode(plain)) as QueuedItem[] };
  } catch { throw new Error('wrong_pin'); }
}

/** Replaces the stored queue (an empty list removes it). A fresh random IV is used for every write. */
export async function save(session: Unlocked, items: QueuedItem[]): Promise<void> {
  if (items.length === 0) { clearQueue(); return; }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, session.key, new TextEncoder().encode(JSON.stringify(items)));
  const sealed: Sealed = { salt: b64(session.salt), iv: b64(iv), data: b64(data) };
  localStorage.setItem(STORE, JSON.stringify(sealed));
}
