import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

export type Flag = 'normal' | 'abnormal' | 'critical';
export interface LabValue { code: string; value: string; unit?: string; low?: number; high?: number; flag: Flag }
/** What the lab is sent: an opaque reference and test codes. No name, phone, address or complaint (placeholder until the lab partner's labelling needs are known). */
export interface LabOrderRequest { reference: string; tests: string[] }
export interface LabResultEvent { eventKey: string; providerRef: string; values: LabValue[]; payloadSha256: string }

export interface LabProvider {
  readonly name: string;
  /** false until a lab partner is contracted and a real sandbox round trip is evidenced. */
  readonly live: boolean;
  createOrder(req: LabOrderRequest): Promise<{ providerRef: string }>;
  verifySignature(rawBody: Buffer, signature: string | undefined): boolean;
  parseResult(rawBody: Buffer): LabResultEvent | null;
}

const safeEq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/** Stand-in for the lab partner (none chosen). HMAC-SHA256 of the raw body in `x-lab-signature`. Never live. */
export class MockLab implements LabProvider {
  readonly name = 'mock-lab';
  readonly live = false;
  orders: LabOrderRequest[] = [];
  failNext = false;
  constructor(private readonly secret: string) {}
  async createOrder(req: LabOrderRequest) {
    if (this.failNext) { this.failNext = false; throw new Error('lab provider unavailable'); }
    this.orders.push(req);
    return { providerRef: `LB-${randomBytes(8).toString('hex').toUpperCase()}` };
  }
  sign(raw: Buffer | string) { return createHmac('sha256', this.secret).update(raw).digest('hex'); }
  verifySignature(raw: Buffer, sig?: string) { return !!sig && safeEq(this.sign(raw), sig); }
  parseResult(raw: Buffer): LabResultEvent | null {
    try {
      const j = JSON.parse(raw.toString('utf8')) as { id?: unknown; reference?: unknown; results?: unknown };
      if ((typeof j.id !== 'string' && typeof j.id !== 'number') || typeof j.reference !== 'string' || !Array.isArray(j.results) || j.results.length < 1 || j.results.length > 50) return null;
      const values: LabValue[] = [];
      for (const r of j.results as Record<string, unknown>[]) {
        if (typeof r.code !== 'string' || !/^[A-Z0-9_]{2,40}$/.test(r.code) || (typeof r.value !== 'string' && typeof r.value !== 'number')) return null;
        if (r.flag !== 'normal' && r.flag !== 'abnormal' && r.flag !== 'critical') return null;
        values.push({ code: r.code, value: String(r.value).slice(0, 60), unit: typeof r.unit === 'string' ? r.unit.slice(0, 20) : undefined,
          low: typeof r.low === 'number' ? r.low : undefined, high: typeof r.high === 'number' ? r.high : undefined, flag: r.flag });
      }
      return { eventKey: `result:${String(j.id)}`, providerRef: j.reference, values, payloadSha256: createHash('sha256').update(raw).digest('hex') };
    } catch { return null; }
  }
}
