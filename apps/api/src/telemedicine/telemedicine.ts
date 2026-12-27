import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

export type SessionMode = 'video' | 'voice';
export type Participant = 'member' | 'clinician';

/** What we send the vendor: our opaque consultation id and the mode. No name, phone, complaint or any health data. */
export interface SessionRequest { reference: string; mode: SessionMode }
export interface SessionResult { sessionRef: string }
export interface JoinLink { url: string; expiresAt: Date }

/** A vendor event reduced to the facts we act on. */
export interface TelemedEvent {
  eventKey: string;
  sessionRef: string;
  type: 'started' | 'ended';
  payloadSha256: string;
}

export interface TelemedicineProvider {
  readonly name: string;
  /** false until a vendor (MyItura or another) is contracted and a real sandbox round trip is evidenced (finding F-65). */
  readonly live: boolean;
  createSession(req: SessionRequest): Promise<SessionResult>;
  /** A short-lived link for one participant. Never stored: a fresh one is issued each time someone joins. */
  joinLink(sessionRef: string, who: Participant, ttlSeconds: number): Promise<JoinLink>;
  verifySignature(rawBody: Buffer, signature: string | undefined, timestamp?: string): boolean;
  parseEvent(rawBody: Buffer): TelemedEvent | null;
}

const safeEq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/**
 * Stand-in for the telemedicine vendor (not yet chosen). Its webhook is signed with HMAC-SHA256 of the raw body in
 * `x-telemed-signature`, the common pattern; the real vendor's scheme replaces this when known. Never live, and the
 * links it returns point at a `.invalid` host so nobody can mistake them for a real call.
 */
export class MockTelemedicine implements TelemedicineProvider {
  readonly name = 'mock-telemedicine';
  readonly live = false;
  sessions: SessionRequest[] = [];
  failNext = false;
  constructor(private readonly secret: string) {}

  async createSession(req: SessionRequest): Promise<SessionResult> {
    if (this.failNext) { this.failNext = false; throw new Error('telemedicine provider unavailable'); }
    this.sessions.push(req);
    return { sessionRef: `TS-${randomBytes(8).toString('hex').toUpperCase()}` };
  }
  async joinLink(sessionRef: string, who: Participant, ttlSeconds: number): Promise<JoinLink> {
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
    return { url: `https://telemedicine.invalid/${sessionRef}?as=${who}&t=${randomBytes(12).toString('hex')}`, expiresAt };
  }
  sign(raw: Buffer | string) { return createHmac('sha256', this.secret).update(raw).digest('hex'); }
  verifySignature(raw: Buffer, sig?: string) { return !!sig && safeEq(this.sign(raw), sig); }
  parseEvent(raw: Buffer): TelemedEvent | null {
    try {
      const j = JSON.parse(raw.toString('utf8')) as { id?: unknown; session?: unknown; type?: unknown };
      if ((typeof j.id !== 'string' && typeof j.id !== 'number') || typeof j.session !== 'string') return null;
      if (j.type !== 'started' && j.type !== 'ended') return null;
      return { eventKey: `${j.type}:${String(j.id)}`, sessionRef: j.session, type: j.type, payloadSha256: createHash('sha256').update(raw).digest('hex') };
    } catch { return null; }
  }
}

/**
 * Daily.co as the stand-in for MyItura until that API is granted. Rooms are private, expire after two hours, hold two
 * people, and are NOT recorded. The room name is random: no consultation id, name or health data reaches Daily. Join tokens
 * carry only a generic display name ("Doctor"/"Patient"). Real calls work, so `live` is true.
 * Webhook signing follows Daily's documented scheme (HMAC-SHA256 over "timestamp.body" with the base64 secret, base64 output,
 * headers x-webhook-timestamp / x-webhook-signature); it has only been checked against our own test fixtures, not a real Daily
 * delivery, so create the webhook in Daily and confirm one real event before relying on it.
 */
export class DailyTelemedicine implements TelemedicineProvider {
  readonly name = 'daily';
  readonly live = true;
  constructor(
    private readonly apiKey: string,
    private readonly webhookSecretB64: string | undefined,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly baseUrl = 'https://api.daily.co/v1',
  ) {}

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init, headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`daily ${init?.method ?? 'GET'} ${path.split('?')[0]} failed with status ${res.status}`);
    return (await res.json()) as T;
  }

  async createSession(req: SessionRequest): Promise<SessionResult> {
    const name = `c-${randomBytes(10).toString('hex')}`;
    const exp = Math.floor(Date.now() / 1000) + 2 * 3600;
    await this.call('/rooms', { method: 'POST', body: JSON.stringify({
      name, privacy: 'private',
      properties: { exp, eject_at_room_exp: true, max_participants: 2, enable_chat: true, enable_knocking: false, start_video_off: req.mode === 'voice', start_audio_off: false },
    }) });
    return { sessionRef: name };
  }

  async joinLink(sessionRef: string, who: Participant, ttlSeconds: number): Promise<JoinLink> {
    const room = await this.call<{ url?: string }>(`/rooms/${encodeURIComponent(sessionRef)}`);
    if (typeof room.url !== 'string') throw new Error('daily room has no url');
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    const t = await this.call<{ token?: string }>('/meeting-tokens', { method: 'POST', body: JSON.stringify({
      properties: { room_name: sessionRef, is_owner: who === 'clinician', user_name: who === 'clinician' ? 'Doctor' : 'Patient', exp, eject_at_token_exp: false },
    }) });
    if (typeof t.token !== 'string') throw new Error('daily returned no token');
    return { url: `${room.url}?t=${t.token}`, expiresAt: new Date(exp * 1000) };
  }

  verifySignature(raw: Buffer, signature?: string, timestamp?: string): boolean {
    if (!this.webhookSecretB64 || !signature || !timestamp) return false;
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;      // replay window: five minutes
    const mac = createHmac('sha256', Buffer.from(this.webhookSecretB64, 'base64')).update(`${timestamp}.${raw.toString('utf8')}`).digest('base64');
    return safeEq(mac, signature);
  }

  parseEvent(raw: Buffer): TelemedEvent | null {
    try {
      const j = JSON.parse(raw.toString('utf8')) as { id?: unknown; type?: unknown; payload?: { room?: unknown } };
      const room = j.payload?.room;
      if (typeof j.id !== 'string' || typeof room !== 'string') return null;
      const type = j.type === 'meeting.started' ? 'started' : j.type === 'meeting.ended' ? 'ended' : null;
      if (!type) return null;                                   // other Daily event types are ignored, not errors
      return { eventKey: `${type}:${j.id}`, sessionRef: room, type, payloadSha256: createHash('sha256').update(raw).digest('hex') };
    } catch { return null; }
  }
}
