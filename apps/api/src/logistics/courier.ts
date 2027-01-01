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
  /** Optional: for partners whose callbacks are unsigned. Re-asks the partner; only a confirmed event is applied. */
  confirmEvent?(ev: CourierEvent): Promise<boolean>;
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

// ---------------------------------------------------------------------------------------------------------------------
// Sendbox (Nigerian courier aggregator). Built from the published docs; NOT yet exercised against the real staging
// service (its staging host served a certificate for another domain when first tried), so `live` stays false (F-66).
//
// What Sendbox can and cannot do, from its docs:
//  - Callback (webhook) payloads are not signed. We put a secret token in the callback URL we register and check it.
//  - The callback body is never trusted for the outcome: we only read the tracking code from it, then ask Sendbox
//    (POST /tracking) for the true status with our own token.
//  - Sendbox has no documented way to return our handover code, ID check or signature. So `delivered` arrives
//    without that proof and the delivery rules REFUSE to complete it ("proof_incomplete"). That is deliberate: it is
//    a business decision (see docs/inputs-needed.md) how the handover is proved, not something to quietly relax.
// ---------------------------------------------------------------------------------------------------------------------
export interface SendboxOptions {
  token: string; baseUrl: string;                    // e.g. https://sandbox.staging.sendbox.co/shipping
  callbackUrl: string;                               // https://<public api>/api/v1/webhooks/courier?t=<webhookToken>
  webhookToken: string;
  contactPhone: string;                              // Pontera operations line, used when no recipient phone is passed
  fetchImpl?: typeof fetch;
  trackingBase?: string;                             // where members see tracking; defaults to Sendbox's own
}
type Json = Record<string, unknown>;
const SENDBOX_STATUS: Record<string, CourierEvent['status'] | undefined> = { pickup_completed: 'picked_up', delivered: 'delivered', delivery_failed: 'failed', failed: 'failed', cancelled: 'failed' };

export class SendboxCourier implements CourierProvider {
  readonly name = 'sendbox';
  readonly live = false;
  private readonly f: typeof fetch;
  constructor(private readonly o: SendboxOptions) { this.f = o.fetchImpl ?? fetch; }

  private async call(path: string, body?: Json): Promise<Json> {
    const res = await this.f(`${this.o.baseUrl}${path}`, {
      method: body ? 'POST' : 'GET', headers: { Authorization: this.o.token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`sendbox ${path} failed with ${res.status}`);   // never include the body: it can echo addresses
    try { return JSON.parse(text) as Json; } catch { throw new Error(`sendbox ${path} returned non-JSON`); }
  }

  private party(first: string, street: string, lat: number, lon: number): Json {
    // Lagos-only for now (pharmacies outside Lagos are deferred); state/city are fixed until structured addresses exist.
    return { first_name: first, last_name: 'Pontera', street: street.slice(0, 200), state: 'Lagos', city: 'Lagos', country: 'NG', phone: this.o.contactPhone, email: 'delivery@example.com', lat, lng: lon };
  }

  async createJob(req: JobRequest): Promise<JobResult> {
    // Only what a rider needs. No patient name, no medicine, no prescription detail is sent.
    const payload: Json = {
      origin: this.party(req.pickup.name.slice(0, 60), req.pickup.addressText, req.pickup.lat, req.pickup.lon),
      destination: this.party('Recipient', req.dropoff.addressText, req.dropoff.lat, req.dropoff.lon),
      weight: 1, dimension: { length: 1, width: 1, height: 1 }, incoming_option: 'pickup', region: 'NG', service_type: 'local',
      package_type: 'general', total_value: 1, currency: 'NGN', channel_code: 'api', service_code: 'standard',
      pickup_date: new Date(Date.now() + 3600_000).toISOString().slice(0, 10),
      items: [{ name: 'Sealed pharmacy parcel', quantity: 1, value: 1, weight: 1 }],
      callback_url: this.o.callbackUrl,
    };
    await this.call('/shipment_delivery_quote', payload);      // fails early if the route is not serviceable
    const made = await this.call('/shipments', payload);
    const code = typeof made.code === 'string' ? made.code : typeof made.tracking_code === 'string' ? made.tracking_code : null;
    if (!code) throw new Error('sendbox did not return a tracking code');
    return { courierRef: code, trackingUrl: `${this.o.trackingBase ?? 'https://sendbox.co/track'}/${encodeURIComponent(code)}` };
  }

  /** The secret token travels in the callback URL's query string, so the controller hands it to us as "signature". */
  verifySignature(_raw: Buffer, token: string | undefined) { return !!token && safeEq(token, this.o.webhookToken); }

  /** Reads only the tracking code from the unsigned body. The real status comes from {@link fetchStatus}. */
  parseEvent(raw: Buffer): CourierEvent | null {
    try {
      const j = JSON.parse(raw.toString('utf8')) as { code?: unknown; tracking_code?: unknown; status_code?: unknown; status?: { code?: unknown } };
      const code = typeof j.code === 'string' ? j.code : typeof j.tracking_code === 'string' ? j.tracking_code : null;
      const st = typeof j.status_code === 'string' ? j.status_code : typeof j.status?.code === 'string' ? j.status.code : null;
      const mapped = st ? SENDBOX_STATUS[st] : undefined;
      if (!code || !mapped) return null;
      return { eventKey: `${st}:${code}`, courierRef: code, status: mapped, idChecked: false, signed: false, payloadSha256: createHash('sha256').update(raw).digest('hex') };
    } catch { return null; }
  }

  async confirmEvent(ev: CourierEvent): Promise<boolean> {
    try { const s = await this.fetchStatus(ev.courierRef); return !!s && SENDBOX_STATUS[s] === ev.status; } catch { return false; }
  }

  /** The trustworthy status, straight from Sendbox with our own token. */
  async fetchStatus(trackingCode: string): Promise<string | null> {
    const j = await this.call('/tracking', { code: trackingCode });
    const s = (j.status as { code?: unknown } | undefined)?.code ?? j.status_code;
    return typeof s === 'string' ? s : null;
  }
}
