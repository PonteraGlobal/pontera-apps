import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

/**
 * Application-layer field encryption (SDS 8: sensitive fields are unreadable from a DB dump alone).
 * AES-256-GCM, versioned keys for rotation. Layout: [1B keyIdLen][keyId][12B iv][16B tag][ciphertext].
 * Production keys must be sourced from a managed KMS (decision D-06); env keys are a dev stand-in.
 */
export class FieldCrypto {
  private readonly keys = new Map<string, Buffer>();
  private readonly activeId: string;

  constructor(spec: string) {
    const entries = spec.split(',').map((p) => p.split(':') as [string, string]);
    for (const [id, key] of entries) this.keys.set(id, Buffer.from(key, 'base64'));
    this.activeId = entries[0][0];
  }

  encrypt(plain: string, aad?: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.activeId)!, iv);
    if (aad) cipher.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const id = Buffer.from(this.activeId);
    return Buffer.concat([Buffer.from([id.length]), id, iv, cipher.getAuthTag(), ct]);
  }

  decrypt(blob: Buffer, aad?: string): string {
    const idLen = blob[0];
    const id = blob.subarray(1, 1 + idLen).toString();
    const key = this.keys.get(id);
    if (!key) throw new Error(`unknown encryption key id: ${id}`);
    const iv = blob.subarray(1 + idLen, 13 + idLen);
    const tag = blob.subarray(13 + idLen, 29 + idLen);
    const ct = blob.subarray(29 + idLen);
    const d = createDecipheriv('aes-256-gcm', key, iv);
    if (aad) d.setAAD(Buffer.from(aad));
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  }
}

export const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex');

export function hmacHex(keyB64: string, data: string): string {
  return createHmac('sha256', Buffer.from(keyB64, 'base64')).update(data).digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ba.length === bb.length && ba.length > 0 && timingSafeEqual(ba, bb);
}

export const newOpaqueToken = (): string => randomBytes(32).toString('base64url');
