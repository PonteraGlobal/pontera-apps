import { createHmac } from 'crypto';
import { SendchampSms } from '../src/auth/sendchamp';
import { DailyTelemedicine } from '../src/telemedicine/telemedicine';
import { SendboxCourier } from '../src/logistics/courier';
import { loadEnv } from '../src/config/env';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
interface Call { url: string; init: RequestInit }

describe('SendchampSms (mocked HTTP; no message is ever sent)', () => {
  it('posts the documented shape with the key in the Authorization header only', async () => {
    const calls: Call[] = [];
    const f = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return json(200, { status: 'success' }); }) as unknown as typeof fetch;
    await new SendchampSms('KEY-123', 'Pontera', 'https://sc.invalid/api/v1', 'dnd', f).send('+2348031234567', 'Your Pontera code is 123456');
    expect(calls[0].url).toBe('https://sc.invalid/api/v1/sms/send');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer KEY-123');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ to: ['2348031234567'], message: 'Your Pontera code is 123456', sender_name: 'Pontera', route: 'dnd' });
    expect(String(calls[0].init.body)).not.toContain('KEY-123');
  });
  it('fails on an HTTP error or a rejected status, without leaking the key or the response body', async () => {
    const bad = (async () => json(401, { message: 'bad key KEY-123 for 2348031234567' })) as unknown as typeof fetch;
    await expect(new SendchampSms('KEY-123', 'Pontera', 'https://sc.invalid', 'dnd', bad).send('+2348031234567', 'x')).rejects.toThrow(/status 401$/);
    const rejected = (async () => json(200, { status: 'error' })) as unknown as typeof fetch;
    await expect(new SendchampSms('K', 'Pontera', 'https://sc.invalid', 'dnd', rejected).send('+2348031234567', 'x')).rejects.toThrow(/rejected/);
  });
});

describe('DailyTelemedicine (mocked HTTP; no room is created)', () => {
  const secret = Buffer.from('a-daily-webhook-secret-for-tests').toString('base64');
  function daily(calls: Call[] = []) {
    const f = (async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      if (url.endsWith('/rooms') && init.method === 'POST') return json(200, { name: JSON.parse(String(init.body)).name });
      if (url.includes('/rooms/')) return json(200, { url: 'https://pontera.daily.invalid/room' });
      if (url.endsWith('/meeting-tokens')) return json(200, { token: 'TOK' });
      return json(404, {});
    }) as unknown as typeof fetch;
    return new DailyTelemedicine('DAILY-KEY', secret, f, 'https://daily.invalid/v1');
  }
  it('creates a private, unrecorded, random-named room and sends no consultation id', async () => {
    const calls: Call[] = [];
    const r = await daily(calls).createSession({ reference: '11111111-1111-4111-8111-111111111111', mode: 'voice' });
    expect(r.sessionRef).toMatch(/^c-[0-9a-f]{20}$/);
    const body = String(calls[0].init.body);
    expect(body).not.toContain('11111111-1111');
    const p = JSON.parse(body);
    expect(p).toMatchObject({ privacy: 'private', properties: { max_participants: 2, start_video_off: true } });
    expect(JSON.stringify(p)).not.toMatch(/record/i);
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer DAILY-KEY');
  });
  it('issues a short-lived per-person token with a generic name; only the clinician is owner', async () => {
    const calls: Call[] = [];
    const d = daily(calls);
    const link = await d.joinLink('c-abc', 'clinician', 300);
    expect(link.url).toBe('https://pontera.daily.invalid/room?t=TOK');
    const tok = JSON.parse(String(calls.find((c) => c.url.endsWith('/meeting-tokens'))!.init.body)).properties;
    expect(tok).toMatchObject({ room_name: 'c-abc', is_owner: true, user_name: 'Doctor' });
    await d.joinLink('c-abc', 'member', 300);
    const mem = JSON.parse(String(calls.filter((c) => c.url.endsWith('/meeting-tokens'))[1].init.body)).properties;
    expect(mem).toMatchObject({ is_owner: false, user_name: 'Patient' });
    expect(link.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 301_000);
  });
  it('verifies the timestamp-and-body signature, rejects replays and tampering, ignores other event types', () => {
    const d = daily();
    const body = Buffer.from(JSON.stringify({ id: 'ev1', type: 'meeting.started', payload: { room: 'c-abc' } }));
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac('sha256', Buffer.from(secret, 'base64')).update(`${ts}.${body.toString()}`).digest('base64');
    expect(d.verifySignature(body, sig, ts)).toBe(true);
    expect(d.verifySignature(Buffer.from(body.toString() + ' '), sig, ts)).toBe(false);
    expect(d.verifySignature(body, sig, String(Number(ts) - 1000))).toBe(false);
    expect(d.verifySignature(body, undefined, ts)).toBe(false);
    expect(new DailyTelemedicine('k', undefined).verifySignature(body, sig, ts)).toBe(false);   // no secret configured: closed
    expect(d.parseEvent(body)).toMatchObject({ eventKey: 'started:ev1', sessionRef: 'c-abc', type: 'started' });
    expect(d.parseEvent(Buffer.from(JSON.stringify({ id: 'x', type: 'participant.joined', payload: { room: 'r' } })))).toBeNull();
  });
});

describe('provider settings', () => {
  const base = { NODE_ENV: 'test', DATABASE_URL: 'postgres://a:b@localhost/x', FIELD_ENCRYPTION_KEYS: `v1:${Buffer.alloc(32, 1).toString('base64')}`, BLIND_INDEX_KEY: Buffer.alloc(32, 2).toString('base64'), OTP_HMAC_KEY: Buffer.alloc(32, 3).toString('base64') };
  it('real providers need their keys, and the failure names the variable only', () => {
    expect(() => loadEnv({ ...base, SMS_PROVIDER: 'sendchamp' } as NodeJS.ProcessEnv)).toThrow(/SENDCHAMP_API_KEY/);
    expect(() => loadEnv({ ...base, TELEMEDICINE_PROVIDER: 'daily' } as NodeJS.ProcessEnv)).toThrow(/DAILY_API_KEY/);
    expect(loadEnv({ ...base, SMS_PROVIDER: 'sendchamp', SENDCHAMP_API_KEY: 'k', TELEMEDICINE_PROVIDER: 'daily', DAILY_API_KEY: 'k' } as NodeJS.ProcessEnv).SMS_PROVIDER).toBe('sendchamp');
  });
});

describe('SendboxCourier (mocked HTTP; no shipment is ever booked)', () => {
  const job = { reference: 'D1', pickup: { name: 'Demo Pharmacy', addressText: '10 Allen Ave Ikeja', lat: 6.6, lon: 3.35 }, dropoff: { addressText: '5 Awolowo Rd Ikoyi', lat: 6.45, lon: 3.43 }, handover: { codeRequired: true as const, idCheck: true, signature: false, recipientMustBePatient: true } };
  const make = (f: typeof fetch) => new SendboxCourier({ token: 'SB-TOKEN', baseUrl: 'https://sb.invalid/shipping', callbackUrl: 'https://api.invalid/api/v1/webhooks/courier?t=WH', webhookToken: 'WH-TOKEN-SECRET', contactPhone: '+2340000000000', fetchImpl: f });
  it('quotes then books, with the token in the header only, and sends no patient or medicine detail', async () => {
    const calls: Call[] = [];
    const f = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return json(201, url.endsWith('/shipments') ? { code: '0001234567' } : { rates: [] }); }) as unknown as typeof fetch;
    const r = await make(f).createJob(job);
    expect(calls.map((c) => c.url)).toEqual(['https://sb.invalid/shipping/shipment_delivery_quote', 'https://sb.invalid/shipping/shipments']);
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe('SB-TOKEN');
    const body = String(calls[1].init.body);
    expect(body).not.toContain('SB-TOKEN');
    expect(JSON.parse(body).callback_url).toContain('/webhooks/courier');
    expect(body).not.toMatch(/prescription|diagnos|patient/i);
    expect(r.courierRef).toBe('0001234567');
  });
  it('fails without leaking the response body, and never books if the quote fails', async () => {
    const calls: Call[] = [];
    const f = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return json(422, { detail: '5 Awolowo Rd Ikoyi' }); }) as unknown as typeof fetch;
    await expect(make(f).createJob(job)).rejects.toThrow(/failed with 422$/);
    expect(calls).toHaveLength(1);
  });
  it('accepts only the secret token; a callback counts only if Sendbox itself confirms the status', async () => {
    const f = (async () => json(201, { status: { code: 'delivered' } })) as unknown as typeof fetch;
    const c = make(f);
    expect(c.verifySignature(Buffer.from('{}'), 'WH-TOKEN-SECRET')).toBe(true);
    expect(c.verifySignature(Buffer.from('{}'), 'nope')).toBe(false);
    expect(c.verifySignature(Buffer.from('{}'), undefined)).toBe(false);
    const ev = c.parseEvent(Buffer.from(JSON.stringify({ code: '0001234567', status_code: 'delivered' })))!;
    expect(ev).toMatchObject({ courierRef: '0001234567', status: 'delivered', idChecked: false, signed: false });
    expect(await c.confirmEvent(ev)).toBe(true);
    const lie = (async () => json(201, { status: { code: 'pending' } })) as unknown as typeof fetch;
    expect(await make(lie).confirmEvent(ev)).toBe(false);
    const down = (async () => { throw new Error('net'); }) as unknown as typeof fetch;
    expect(await make(down).confirmEvent(ev)).toBe(false);
    expect(c.parseEvent(Buffer.from('not json'))).toBeNull();
  });
  it('is marked not live', () => { expect(make(fetch).live).toBe(false); });
});
