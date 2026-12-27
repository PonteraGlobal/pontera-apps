import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

export interface JobRequest {
  reference: string;            // our delivery id
  pickup: { name: string; addressText: string; lat: number; lon: number };
  dropoff: { addressText: string; lat: number; lon: number };
  /** Conditions the rider must meet. The medicine and the patient's identity are NOT sent to the courier. */
  handover: { codeRequired: true; idCheck: boolean; signature: boolean; recipientMustBePatient: boolean };
}
export interface JobResult { courierRef: string; trackingUrl: string }

/** A courier event reduced to the facts we act on. */
export interface CourierEvent {
  eventKey: string;
  courierRef: string;
  status: 'picked_up' | 'delivered' | 'failed';
  handoverCode?: string;
  idChecked: boolean;
  signed: boolean;
  payloadSha256: string;
}

export interface CourierProvider {
  readonly name: string;
  /** false until an API partner is contracted and a real sandbox round trip is evidenced (finding F-66). */
  readonly live: boolean;
  createJob(req: JobRequest): Promise<JobResult>;
  verifySignature(rawBody: Buffer, signature: string | undefined): boolean;
  parseEvent(rawBody: Buffer): CourierEvent | null;
}

const safeEq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/**
 * Stand-in for the courier API partner (not yet chosen). Its webhook is signed with HMAC-SHA256 of the raw body in
 * `x-courier-signature`, the common pattern; the real partner's scheme replaces this when known. Never live.
 */
export class MockCourier implements CourierProvider {
  readonly name = 'mock-courier';
  readonly live = false;
  jobs: JobRequest[] = [];
  failNext = false;
  constructor(private readonly secret: string) {}

  async createJob(req: JobRequest): Promise<JobResult> {
    if (this.failNext) { this.failNext = false; throw new Error('courier provider unavailable'); }
    this.jobs.push(req);
    const courierRef = `CR-${randomBytes(8).toString('hex').toUpperCase()}`;
    return { courierRef, trackingUrl: `https://tracking.invalid/${courierRef}` };
  }
  sign(raw: Buffer | string) { return createHmac('sha256', this.secret).update(raw).digest('hex'); }
  verifySignature(raw: Buffer, sig?: string) { return !!sig && safeEq(this.sign(raw), sig); }
  parseEvent(raw: Buffer): CourierEvent | null {
    try {
      const j = JSON.parse(raw.toString('utf8')) as { id?: unknown; reference?: unknown; status?: unknown; proof?: { code?: unknown; idChecked?: unknown; signed?: unknown } };
      if ((typeof j.id !== 'string' && typeof j.id !== 'number') || typeof j.reference !== 'string') return null;
      if (j.status !== 'picked_up' && j.status !== 'delivered' && j.status !== 'failed') return null;
      return {
        eventKey: `${j.status}:${String(j.id)}`, courierRef: j.reference, status: j.status,
        handoverCode: typeof j.proof?.code === 'string' ? j.proof.code : undefined,
        idChecked: j.proof?.idChecked === true, signed: j.proof?.signed === true,
        payloadSha256: createHash('sha256').update(raw).digest('hex'),
      };
    } catch { return null; }
  }
}
