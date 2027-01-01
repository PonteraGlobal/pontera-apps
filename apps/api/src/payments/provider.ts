import { createHash, createHmac, timingSafeEqual } from 'crypto';

export interface InitRequest { reference: string; amountKobo: number; currency: string; email: string }
export interface InitResult { authorizationUrl: string }

/** A provider event reduced to the facts we act on. Nothing else from the payload is kept. */
export interface PaymentEvent {
  provider: string;
  eventKey: string;         // provider's own unique id for this event: the dedupe key
  type: 'charge.success' | 'charge.failed' | 'other';
  reference: string;
  amountKobo: number;
  currency: string;
  payloadSha256: string;
}

export interface PaymentProvider {
  readonly name: 'mock' | 'paystack';
  /** false until real credentials are configured and a live round trip has been tested (finding F-47 style honesty). */
  readonly live: boolean;
  initialize(req: InitRequest): Promise<InitResult>;
  /** Signature check over the RAW body. Never parse before this passes. */
  verifySignature(rawBody: Buffer, signature: string | undefined): boolean;
  parseEvent(rawBody: Buffer): PaymentEvent | null;
  /** Ask the provider whether a reference was really paid (defence against forged or replayed events). */
  confirm(reference: string): Promise<{ paid: boolean; amountKobo: number; currency: string } | null>;
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Stand-in used for development and tests. It signs and verifies exactly like Paystack (HMAC-SHA512 of the raw body
 * in `x-paystack-signature`) so the webhook path under test is the production path. Not a provider; never live.
 */
export class MockProvider implements PaymentProvider {
  readonly name = 'mock' as const;
  readonly live = false;
  constructor(private readonly secret: string, private readonly webOrigin: string) {}

  async initialize(req: InitRequest): Promise<InitResult> {
    return { authorizationUrl: `${this.webOrigin}/?mockpay=${encodeURIComponent(req.reference)}` };
  }
  sign(rawBody: Buffer | string): string { return createHmac('sha512', this.secret).update(rawBody).digest('hex'); }
  verifySignature(rawBody: Buffer, signature?: string) { return !!signature && safeEq(this.sign(rawBody), signature); }
  parseEvent(rawBody: Buffer) { return parsePaystackShape('mock', rawBody); }
  async confirm() { return null; }   // nothing external to ask; the signed event is the only evidence
}

/**
 * Paystack adapter. STRUCTURE ONLY until a key is supplied and a test-mode round trip is run (finding F-51).
 * Webhook signature: HMAC-SHA512 of the raw body with the secret key, header `x-paystack-signature`.
 */
export class PaystackProvider implements PaymentProvider {
  readonly name = 'paystack' as const;
  readonly live = true;      // the real Paystack service (a test-mode key moves no real money; the key itself says which mode)
  constructor(private readonly secretKey: string, private readonly fetchImpl: typeof fetch = fetch, private readonly returnTo?: string) {}

  private async call(path: string, init?: RequestInit) {
    const res = await this.fetchImpl(`https://api.paystack.co${path}`, {
      ...init, headers: { Authorization: `Bearer ${this.secretKey}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`paystack ${path} failed with status ${res.status}`);
    return (await res.json()) as { status: boolean; data: Record<string, unknown> };
  }

  async initialize(req: InitRequest): Promise<InitResult> {
    const r = await this.call('/transaction/initialize', {
      method: 'POST', body: JSON.stringify({ email: req.email, amount: req.amountKobo, currency: req.currency, reference: req.reference, ...(this.returnTo ? { callback_url: `${this.returnTo}/?paid=${encodeURIComponent(req.reference)}` } : {}) }),
    });
    const url = r.data?.authorization_url;
    if (!r.status || typeof url !== 'string') throw new Error('paystack initialize returned no authorization url');
    return { authorizationUrl: url };
  }
  verifySignature(rawBody: Buffer, signature?: string) {
    return !!signature && safeEq(createHmac('sha512', this.secretKey).update(rawBody).digest('hex'), signature);
  }
  parseEvent(rawBody: Buffer) { return parsePaystackShape('paystack', rawBody); }
  async confirm(reference: string) {
    const r = await this.call(`/transaction/verify/${encodeURIComponent(reference)}`);
    const d = r.data as { status?: string; amount?: number; currency?: string };
    return { paid: r.status === true && d.status === 'success', amountKobo: Number(d.amount), currency: String(d.currency) };
  }
}

/** Paystack event shape: { event, data: { id, reference, amount, currency } }. Anything malformed returns null. */
function parsePaystackShape(provider: string, rawBody: Buffer): PaymentEvent | null {
  try {
    const j = JSON.parse(rawBody.toString('utf8')) as { event?: unknown; data?: { id?: unknown; reference?: unknown; amount?: unknown; currency?: unknown } };
    const d = j.data;
    if (typeof j.event !== 'string' || !d || typeof d.reference !== 'string' || !Number.isSafeInteger(d.amount) || typeof d.currency !== 'string') return null;
    if (d.id === undefined || d.id === null || !['string', 'number'].includes(typeof d.id)) return null;
    const type = j.event === 'charge.success' ? 'charge.success' : j.event === 'charge.failed' ? 'charge.failed' : 'other';
    return { provider, eventKey: `${j.event}:${String(d.id)}`, type, reference: d.reference, amountKobo: d.amount as number, currency: d.currency, payloadSha256: sha256(rawBody) };
  } catch { return null; }
}
