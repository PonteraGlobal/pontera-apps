import request from 'supertest';
import { Harness, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { PAYMENTS } from '../src/common/tokens';
import { MockProvider, PaymentEvent, PaymentProvider, PaystackProvider } from '../src/payments/provider';
import { PaymentsService } from '../src/payments/payments.service';
import { lagosToday } from '../src/members/members.controller';
import { loadEnv } from '../src/config/env';
import { addDays } from '@pontera/shared';
import { createHmac } from 'crypto';

let h: Harness;
let mock: MockProvider;
beforeAll(async () => { h = await bootApp(); mock = h.app.get(PAYMENTS) as MockProvider; });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());

async function as(role: string, factors = ['otp', 'mfa']) {
  const u = await seedUser(h, [role]);
  const s = await h.app.get(SessionService).create(u.id, factors, null);
  return { ...u, auth: { Authorization: `Bearer ${s.token}` } };
}
const member = () => as('member', ['otp']);
let seq = 0;
const eventBody = (reference: string, amount: number, over: Record<string, unknown> = {}, event = 'charge.success') =>
  Buffer.from(JSON.stringify({ event, data: { id: `evt-${Date.now()}-${++seq}`, reference, amount, currency: 'NGN', ...over } }));
const post = (body: Buffer, sig = mock.sign(body)) =>
  http().post('/api/v1/webhooks/payments').set('Content-Type', 'application/json').set('x-paystack-signature', sig).send(body.toString());
const policyOf = async (id: string) => (await h.owner.query(`SELECT to_char(commencement_date,'YYYY-MM-DD') c, to_char(paid_through,'YYYY-MM-DD') p FROM policies WHERE member_user_id=$1`, [id])).rows[0];
async function startPayment(m: { auth: Record<string, string> }) {
  const r = await http().post('/api/v1/payments').set(m.auth).send({ planCode: 'placeholder-monthly' }).expect(201);
  return r.body as { reference: string; amountKobo: number; authorizationUrl: string; live: boolean; planStatus: string };
}

describe('starting a payment', () => {
  it('creates an intent, returns the provider URL, says it is a placeholder price and not live', async () => {
    const m = await member();
    const p = await startPayment(m);
    expect(p).toMatchObject({ amountKobo: 100000, live: false, planStatus: 'placeholder' });
    expect(p.reference).toMatch(/^PNT-[0-9A-F]{24}$/);
    expect(p.authorizationUrl).toContain(p.reference);
    expect((await h.owner.query('SELECT status FROM payment_intents WHERE reference=$1', [p.reference])).rows[0].status).toBe('initiated');
    expect(await policyOf(m.id)).toBeUndefined();          // starting a payment never grants cover
  });

  it('refuses an unknown plan, other roles, and too many unpaid attempts', async () => {
    const m = await member();
    await http().post('/api/v1/payments').set(m.auth).send({ planCode: 'nope' }).expect(400);
    await http().post('/api/v1/payments').set(m.auth).send({}).expect(400);
    const n = await as('triage_nurse');
    await http().post('/api/v1/payments').set(n.auth).send({ planCode: 'placeholder-monthly' }).expect(403);
    await http().post('/api/v1/payments').send({ planCode: 'placeholder-monthly' }).expect(401);
    for (let i = 0; i < 5; i++) await startPayment(m);
    await http().post('/api/v1/payments').set(m.auth).send({ planCode: 'placeholder-monthly' }).expect(429);
  });

  it('marks the intent failed and charges nothing when the provider is down', async () => {
    const down: PaymentProvider = Object.assign(Object.create(mock), { initialize: async () => { throw new Error('provider down'); } });
    const h2 = await bootApp({ payments: down });
    try {
      const u = await seedUser(h2, ['member']);
      const s = await h2.app.get(SessionService).create(u.id, ['otp'], null);
      await request(h2.app.getHttpServer()).post('/api/v1/payments').set({ Authorization: `Bearer ${s.token}` }).send({ planCode: 'placeholder-monthly' }).expect(503);
      expect((await h2.owner.query(`SELECT status FROM payment_intents WHERE member_user_id=$1`, [u.id])).rows[0].status).toBe('failed');
    } finally { await h2.close(); }
  });

  it('sends no personal data to the provider', async () => {
    let seen: unknown;
    const spy: PaymentProvider = Object.assign(Object.create(mock), { initialize: async (r: unknown) => { seen = r; return { authorizationUrl: 'http://x' }; } });
    const h2 = await bootApp({ payments: spy });
    try {
      const u = await seedUser(h2, ['member']);
      const s = await h2.app.get(SessionService).create(u.id, ['otp'], null);
      await request(h2.app.getHttpServer()).post('/api/v1/payments').set({ Authorization: `Bearer ${s.token}` }).send({ planCode: 'placeholder-monthly' }).expect(201);
      const text = JSON.stringify(seen);
      expect(text).not.toContain(u.phone); expect(text).not.toContain(u.phone.slice(-9)); expect(text).not.toContain(u.id);
    } finally { await h2.close(); }
  });
});

describe('webhook: signature and parsing', () => {
  it('rejects a missing or wrong signature and changes nothing', async () => {
    const m = await member(); const { reference } = await startPayment(m);
    const body = eventBody(reference, 100000);
    await http().post('/api/v1/webhooks/payments').set('Content-Type', 'application/json').send(body.toString()).expect(401);
    await post(body, 'deadbeef').expect(401);
    await post(body, createHmac('sha512', 'wrong-secret').update(body).digest('hex')).expect(401);
    expect(await policyOf(m.id)).toBeUndefined();
    expect((await h.owner.query(`SELECT 1 FROM audit_events WHERE action='payment.webhook' AND outcome='denied'`)).rowCount).toBeGreaterThan(0);
  });

  it('rejects a body altered after signing', async () => {
    const m = await member(); const { reference } = await startPayment(m);
    const body = eventBody(reference, 100000); const sig = mock.sign(body);
    const tampered = Buffer.from(body.toString().replace('100000', '1'));
    await post(tampered, sig).expect(401);
  });

  it('answers 400 to a correctly signed but malformed body and ignores unrelated events', async () => {
    const bad = Buffer.from('{"event":"charge.success","data":{"reference":5}}');
    await post(bad).expect(400);
    await post(Buffer.from('not json')).expect(400);
    const m = await member(); const { reference } = await startPayment(m);
    const other = await post(eventBody(reference, 100000, {}, 'transfer.success')).expect(200);
    expect(other.body.outcome).toBe('ignored');
    expect(await policyOf(m.id)).toBeUndefined();
  });
});

describe('verified payment starts and extends cover', () => {
  it('starts cover today, writes a ledger row, audits it, and the cover endpoint reflects it', async () => {
    const m = await member(); const { reference, amountKobo } = await startPayment(m);
    const r = await post(eventBody(reference, amountKobo)).expect(200);
    expect(r.body.outcome).toBe('cover_started');
    expect(await policyOf(m.id)).toEqual({ c: lagosToday(), p: addDays(lagosToday(), 30) });
    expect((await h.owner.query('SELECT amount_kobo, entry_type FROM ledger_entries WHERE member_user_id=$1', [m.id])).rows).toEqual([{ amount_kobo: '100000', entry_type: 'contribution' }]);
    expect((await h.owner.query(`SELECT status FROM payment_intents WHERE reference=$1`, [reference])).rows[0].status).toBe('succeeded');
    expect((await h.owner.query(`SELECT 1 FROM audit_events WHERE action='payment.cover_started' AND resource_id=$1`, [reference])).rowCount).toBe(1);
    const cover = await http().get('/api/v1/members/me/cover').set(m.auth).expect(200);
    expect(cover.body.cover.status).toBe('active');
    // a brand-new policy is inside its waiting period, so the rules engine (not payments) still says general illness is not yet available
    expect(cover.body.benefits.find((b: { category: string }) => b.category === 'general_illness').allowed).toBe(false);
    expect(cover.body.benefits.find((b: { category: string }) => b.category === 'accident').allowed).toBe(true);
  });

  it('extends from the existing paid-through date on renewal', async () => {
    const m = await member(); const a = await startPayment(m);
    await post(eventBody(a.reference, a.amountKobo)).expect(200);
    const b = await startPayment(m);
    expect((await post(eventBody(b.reference, b.amountKobo))).body.outcome).toBe('cover_extended');
    expect((await policyOf(m.id)).p).toBe(addDays(lagosToday(), 60));
    expect((await h.owner.query('SELECT count(*) n FROM ledger_entries WHERE member_user_id=$1', [m.id])).rows[0].n).toBe('2');
  });

  it('still renews inside the grace period, from the old paid-through date', async () => {
    const m = await member();
    await h.owner.query(`INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'placeholder-v0',$2,$3)`,
      [m.id, addDays(lagosToday(), -100), addDays(lagosToday(), -10)]);   // ten days overdue: grace
    const p = await startPayment(m);
    expect((await post(eventBody(p.reference, p.amountKobo))).body.outcome).toBe('cover_extended');
    expect((await policyOf(m.id)).p).toBe(addDays(lagosToday(), 20));
  });

  it('records money after the grace period but does NOT restore cover: held for finance review (reinstatement needs insurer approval)', async () => {
    const m = await member();
    const was = addDays(lagosToday(), -45);                                  // 15 days beyond a 30-day grace
    await h.owner.query(`INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'placeholder-v0',$2,$3)`, [m.id, addDays(lagosToday(), -200), was]);
    const p = await startPayment(m);
    expect((await post(eventBody(p.reference, p.amountKobo))).body.outcome).toBe('held_for_review');
    expect((await policyOf(m.id)).p).toBe(was);
    expect((await h.owner.query(`SELECT status FROM payment_intents WHERE reference=$1`, [p.reference])).rows[0].status).toBe('held_for_review');
    expect((await h.owner.query('SELECT 1 FROM ledger_entries WHERE payment_intent_id=(SELECT id FROM payment_intents WHERE reference=$1)', [p.reference])).rowCount).toBe(1);
    const fin = await as('finance_officer');
    const held = await http().get('/api/v1/finance/payments/held').set(fin.auth).expect(200);
    expect(held.body.map((x: { reference: string }) => x.reference)).toContain(p.reference);
  });
});

describe('idempotency and fraud resistance', () => {
  it('a replayed event does not extend cover or add a ledger row', async () => {
    const m = await member(); const p = await startPayment(m);
    const body = eventBody(p.reference, p.amountKobo);
    expect((await post(body)).body.outcome).toBe('cover_started');
    expect((await post(body)).body.outcome).toBe('duplicate_event');
    expect((await policyOf(m.id)).p).toBe(addDays(lagosToday(), 30));
    expect((await h.owner.query('SELECT count(*) n FROM ledger_entries WHERE member_user_id=$1', [m.id])).rows[0].n).toBe('1');
  });

  it('two different events for the same reference settle once', async () => {
    const m = await member(); const p = await startPayment(m);
    expect((await post(eventBody(p.reference, p.amountKobo))).body.outcome).toBe('cover_started');
    expect((await post(eventBody(p.reference, p.amountKobo))).body.outcome).toBe('already_settled');
    expect((await h.owner.query('SELECT count(*) n FROM ledger_entries WHERE member_user_id=$1', [m.id])).rows[0].n).toBe('1');
  });

  it('20 concurrent deliveries of one event settle exactly once', async () => {
    const m = await member(); const p = await startPayment(m);
    const body = eventBody(p.reference, p.amountKobo);
    const rs = await Promise.all(Array.from({ length: 20 }, () => post(body)));
    const outcomes = rs.map((r) => r.body.outcome as string);
    expect(outcomes.filter((o) => o === 'cover_started')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'duplicate_event')).toHaveLength(19);
    expect((await h.owner.query('SELECT count(*) n FROM ledger_entries WHERE member_user_id=$1', [m.id])).rows[0].n).toBe('1');
    expect((await policyOf(m.id)).p).toBe(addDays(lagosToday(), 30));
  });

  it('two concurrent payments by one member extend in sequence, never from the same date', async () => {
    const m = await member(); const a = await startPayment(m); const b = await startPayment(m);
    await Promise.all([post(eventBody(a.reference, a.amountKobo)), post(eventBody(b.reference, b.amountKobo))]);
    expect((await policyOf(m.id)).p).toBe(addDays(lagosToday(), 60));
  });

  it('an underpayment credits nothing and is held for review', async () => {
    const m = await member(); const p = await startPayment(m);
    expect((await post(eventBody(p.reference, 100))).body.outcome).toBe('amount_mismatch');
    expect(await policyOf(m.id)).toBeUndefined();
    expect((await h.owner.query('SELECT 1 FROM ledger_entries WHERE member_user_id=$1', [m.id])).rowCount).toBe(0);
    expect((await h.owner.query(`SELECT status FROM payment_intents WHERE reference=$1`, [p.reference])).rows[0].status).toBe('amount_mismatch');
  });

  it('a wrong currency credits nothing', async () => {
    const m = await member(); const p = await startPayment(m);
    expect((await post(eventBody(p.reference, p.amountKobo, { currency: 'USD' }))).body.outcome).toBe('amount_mismatch');
    expect(await policyOf(m.id)).toBeUndefined();
  });

  it('an unknown reference changes nothing and is audited as an error', async () => {
    const r = await post(eventBody('PNT-DOESNOTEXIST', 100000));
    expect(r.status).toBe(200);
    expect(r.body.outcome).toBe('unknown_reference');
    expect((await h.owner.query(`SELECT 1 FROM audit_events WHERE action='payment.unknown_reference' AND outcome='error' AND resource_id='PNT-DOESNOTEXIST'`)).rowCount).toBe(1);
  });

  it('a failed charge never grants cover, and a late success after failure is not applied', async () => {
    const m = await member(); const p = await startPayment(m);
    expect((await post(eventBody(p.reference, p.amountKobo, {}, 'charge.failed'))).body.outcome).toBe('failed');
    expect((await post(eventBody(p.reference, p.amountKobo))).body.outcome).toBe('already_settled');
    expect(await policyOf(m.id)).toBeUndefined();
  });

  it('refuses to believe a success the provider does not confirm', async () => {
    const strict: PaymentProvider = Object.assign(Object.create(mock), { confirm: async () => ({ paid: false, amountKobo: 100000, currency: 'NGN' }) });
    const h2 = await bootApp({ payments: strict });
    try {
      const u = await seedUser(h2, ['member']);
      const s = await h2.app.get(SessionService).create(u.id, ['otp'], null);
      const auth = { Authorization: `Bearer ${s.token}` };
      const pay = (await request(h2.app.getHttpServer()).post('/api/v1/payments').set(auth).send({ planCode: 'placeholder-monthly' }).expect(201)).body;
      const out = await h2.app.get(PaymentsService).applyEvent({ provider: 'mock', eventKey: 'x1', type: 'charge.success', reference: pay.reference, amountKobo: 100000, currency: 'NGN', payloadSha256: 'h' } satisfies PaymentEvent);
      expect(out).toBe('rejected_unconfirmed');
      expect((await h2.owner.query('SELECT 1 FROM policies WHERE member_user_id=$1', [u.id])).rowCount).toBe(0);
    } finally { await h2.close(); }
  });
});

describe('data stored', () => {
  it('keeps no raw provider payload and no personal data in provider_events', async () => {
    const m = await member(); const p = await startPayment(m);
    await post(eventBody(p.reference, p.amountKobo, { customer: { email: 'someone@example.com', phone: m.phone } })).expect(200);
    const rows = (await h.owner.query(`SELECT * FROM provider_events WHERE reference=$1`, [p.reference])).rows;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toMatch(/someone@example|2348|customer/);
    expect(rows[0].payload_sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('database enforcement (not just the API)', () => {
  it('the runtime role cannot write policies, ledger or provider events directly, and cannot alter the ledger', async () => {
    const m = await member(); const p = await startPayment(m);
    await post(eventBody(p.reference, p.amountKobo));
    const db = h.db;
    await expect(db.tx((c) => c.query(`INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'placeholder-v0',now(),now()+interval '1 year')`, [m.id]), { userId: m.id })).rejects.toThrow();
    await expect(db.tx((c) => c.query(`UPDATE policies SET paid_through = paid_through + 365 WHERE member_user_id=$1`, [m.id]), { userId: m.id })).rejects.toThrow();
    await expect(db.tx((c) => c.query(`INSERT INTO ledger_entries(member_user_id, entry_type, amount_kobo, currency) VALUES ($1,'contribution',999999,'NGN')`, [m.id]), { userId: m.id })).rejects.toThrow();
    await expect(db.tx((c) => c.query(`INSERT INTO provider_events(provider,event_key,event_type,payload_sha256,outcome) VALUES ('x','y','z','h','received')`), { userId: m.id })).rejects.toThrow();
    // a member cannot mark their own intent as succeeded or edit amounts
    const p2 = await startPayment(m);
    const upd = await db.tx((c) => c.query(`UPDATE payment_intents SET status='succeeded' WHERE reference=$1`, [p2.reference]), { userId: m.id }).catch(() => 'denied');
    expect(upd === 'denied' || (upd as { rowCount: number }).rowCount === 0).toBe(true);
    expect((await h.owner.query(`SELECT status FROM payment_intents WHERE reference=$1`, [p2.reference])).rows[0].status).toBe('initiated');
  });

  it('the ledger is append-only even for the table owner', async () => {
    const m = await member(); const p = await startPayment(m);
    await post(eventBody(p.reference, p.amountKobo));
    await expect(h.owner.query(`UPDATE ledger_entries SET amount_kobo = 1 WHERE member_user_id=$1`, [m.id])).rejects.toThrow(/append-only/);
    await expect(h.owner.query(`DELETE FROM ledger_entries WHERE member_user_id=$1`, [m.id])).rejects.toThrow(/append-only/);
    await expect(h.owner.query(`TRUNCATE ledger_entries`)).rejects.toThrow(/append-only/);
  });

  it('members see only their own payments and wallet; finance sees all held; others see none', async () => {
    const a = await member(), b = await member();
    const pa = await startPayment(a);
    await post(eventBody(pa.reference, pa.amountKobo));
    const wa = (await http().get('/api/v1/members/me/wallet').set(a.auth).expect(200)).body;
    expect(wa.totalContributedKobo).toBe(100000);
    expect(wa.note).toMatch(/read-only/);
    const wb = (await http().get('/api/v1/members/me/wallet').set(b.auth).expect(200)).body;
    expect(wb.totalContributedKobo).toBe(0);
    expect(wb.entries).toEqual([]);
    expect(JSON.stringify(wb)).not.toContain(pa.reference);
    // member cannot read the finance queue; neither can a clinician
    await http().get('/api/v1/finance/payments/held').set(a.auth).expect(403);
    const n = await as('triage_nurse');
    await http().get('/api/v1/finance/payments/held').set(n.auth).expect(403);
  });

  it('a finance officer without the database role still reads nothing (policy checks role_assignments)', async () => {
    const ghost = await member();                       // holds no finance role
    const rows = await h.db.tx((c) => c.query('SELECT 1 FROM payment_intents'), { userId: ghost.id });
    expect(rows.rowCount).toBe(0);
  });
});

describe('mock completion (dev only)', () => {
  it('completes through the same signed path, is idempotent, and only for the member\'s own payment', async () => {
    const m = await member(), other = await member();
    const p = await startPayment(m);
    await http().post(`/api/v1/payments/${p.reference}/mock-complete`).set(other.auth).expect(404);
    const r = await http().post(`/api/v1/payments/${p.reference}/mock-complete`).set(m.auth).expect(200);
    expect(r.body.outcome).toBe('cover_started');
    expect((await http().post(`/api/v1/payments/${p.reference}/mock-complete`).set(m.auth).expect(200)).body.outcome).toBe('duplicate_event');
    expect((await policyOf(m.id)).p).toBe(addDays(lagosToday(), 30));
  });

  it('does not exist when the real provider is configured', async () => {
    const real = new PaystackProvider('sk_test_dummy', (async () => { throw new Error('no network in tests'); }) as unknown as typeof fetch);
    const h2 = await bootApp({ payments: real });
    try {
      const u = await seedUser(h2, ['member']);
      const s = await h2.app.get(SessionService).create(u.id, ['otp'], null);
      await request(h2.app.getHttpServer()).post('/api/v1/payments/PNT-X/mock-complete').set({ Authorization: `Bearer ${s.token}` }).expect(404);
    } finally { await h2.close(); }
  });
});

describe('confirming on return from the payment page (no public web address needed)', () => {
  it('asks the provider, settles once, and never believes the browser; unpaid and other members\' references do nothing', async () => {
    let paid = false;
    const mock = new MockProvider('s'.repeat(32), 'http://localhost:3001');
    const fake: PaymentProvider = Object.assign(Object.create(mock), { name: 'paystack', confirm: async (_ref: string) => ({ paid, amountKobo: 50000, currency: 'NGN' }) });
    const h2 = await bootApp({ payments: fake });
    try {
      const mk = async () => { const u = await seedUser(h2, ['member']); const s = await h2.app.get(SessionService).create(u.id, ['otp'], null); return { id: u.id, auth: { Authorization: `Bearer ${s.token}` } }; };
      const m = await mk(), other = await mk();
      const api = () => request(h2.app.getHttpServer());
      const plan = (await api().get('/api/v1/plans').set(m.auth).expect(200)).body[0].code;
      const ref = (await api().post('/api/v1/payments').set(m.auth).send({ planCode: plan, amountKobo: 50000 }).expect(201)).body.reference;
      await api().post(`/api/v1/payments/${ref}/confirm`).set(other.auth).expect(404);                                  // not their payment
      await api().post('/api/v1/payments/not-a-reference/confirm').set(m.auth).expect(400);
      expect((await api().post(`/api/v1/payments/${ref}/confirm`).set(m.auth).expect(200)).body.outcome).toBe('not_paid_yet');
      paid = true;
      expect((await api().post(`/api/v1/payments/${ref}/confirm`).set(m.auth).expect(200)).body.outcome).toBe('cover_started');
      expect((await api().post(`/api/v1/payments/${ref}/confirm`).set(m.auth).expect(200)).body.outcome).toBe('duplicate_event');
    } finally { await h2.close(); }
  });
});

describe('Paystack adapter (structure; no live call is made)', () => {
  const key = 'sk_test_example_key';
  it('verifies signatures the way Paystack documents (HMAC-SHA512 of the raw body)', () => {
    const p = new PaystackProvider(key);
    const body = Buffer.from('{"event":"charge.success","data":{"id":1,"reference":"r","amount":5,"currency":"NGN"}}');
    const good = createHmac('sha512', key).update(body).digest('hex');
    expect(p.verifySignature(body, good)).toBe(true);
    expect(p.verifySignature(body, good.slice(1) + '0')).toBe(false);
    expect(p.verifySignature(body, undefined)).toBe(false);
    expect(p.live).toBe(true);     // real Paystack (a test-mode key moves no real money)
  });
  it('sends the amount in kobo with a synthetic email, and parses initialize and verify responses', async () => {
    const calls: { url: string; body?: string; auth?: string }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: init.body as string, auth: (init.headers as Record<string, string>).Authorization });
      return { ok: true, status: 200, json: async () => url.includes('verify')
        ? { status: true, data: { status: 'success', amount: 100000, currency: 'NGN' } }
        : { status: true, data: { authorization_url: 'https://checkout.paystack.com/abc' } } };
    }) as unknown as typeof fetch;
    const p = new PaystackProvider(key, fake);
    expect((await p.initialize({ reference: 'R1', amountKobo: 100000, currency: 'NGN', email: 'r1@payments.pontera.invalid' })).authorizationUrl).toBe('https://checkout.paystack.com/abc');
    expect(JSON.parse(calls[0].body!)).toEqual({ email: 'r1@payments.pontera.invalid', amount: 100000, currency: 'NGN', reference: 'R1' });
    expect(calls[0].auth).toBe(`Bearer ${key}`);
    expect(await p.confirm('R1')).toEqual({ paid: true, amountKobo: 100000, currency: 'NGN' });
  });
  it('treats a provider error as a failure, not a success', async () => {
    const p = new PaystackProvider(key, (async () => ({ ok: false, status: 500, json: async () => ({}) })) as unknown as typeof fetch);
    await expect(p.initialize({ reference: 'R', amountKobo: 1, currency: 'NGN', email: 'a@b.invalid' })).rejects.toThrow();
    await expect(p.confirm('R')).rejects.toThrow();
  });
});

describe('configuration', () => {
  const base = { DATABASE_URL: 'postgres://u:p@h/db', FIELD_ENCRYPTION_KEYS: `v1:${Buffer.alloc(32, 1).toString('base64')}`, BLIND_INDEX_KEY: Buffer.alloc(32, 2).toString('base64'), OTP_HMAC_KEY: Buffer.alloc(32, 3).toString('base64') };
  it('forbids the mock payment provider in production and requires a key for Paystack', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', SMS_PROVIDER: 'stub' } as never)).toThrow(/PAYMENTS_PROVIDER/);
    expect(() => loadEnv({ ...base, NODE_ENV: 'test', PAYMENTS_PROVIDER: 'paystack' } as never)).toThrow(/PAYSTACK_SECRET_KEY/);
    expect(loadEnv({ ...base, NODE_ENV: 'test', PAYMENTS_PROVIDER: 'paystack', PAYSTACK_SECRET_KEY: 'sk_test_x' } as never).PAYMENTS_PROVIDER).toBe('paystack');
  });
});
