import request from 'supertest';
import { Harness, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { GeoProvider, MapboxGeo, Place } from '../src/geo/geo';
import { lagosToday } from '../src/members/members.controller';
import { addDays } from '@pontera/shared';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('MapboxGeo (mocked HTTP; no request leaves the machine)', () => {
  const urls: string[] = [];
  const mk = (handler: (url: string) => Response | Promise<Response>, cacheMs = 600_000) =>
    new MapboxGeo('TOKEN-ABC', (async (u: string) => { urls.push(u); return handler(u); }) as unknown as typeof fetch, 'https://mb.invalid', 3000, cacheMs);
  const o = { lat: 6.5, lon: 3.35 };
  const dests = [{ id: 'a', point: { lat: 6.51, lon: 3.36 } }, { id: 'b', point: { lat: 6.52, lon: 3.37 } }];

  it('asks the Matrix API for driving distances from one origin and converts metres to km; coordinates only', async () => {
    urls.length = 0;
    const g = mk(() => json(200, { distances: [[0, 4210, 9800]] }));
    expect(await g.roadKm(o, dests)).toEqual({ a: 4.21, b: 9.8 });
    const u = new URL(urls[0]);
    expect(u.pathname).toBe('/directions-matrix/v1/mapbox/driving/3.350000,6.500000;3.360000,6.510000;3.370000,6.520000');
    expect(u.searchParams.get('sources')).toBe('0'); expect(u.searchParams.get('annotations')).toBe('distance');
    expect(urls[0]).not.toMatch(/[?&](id|name)=/);
  });
  it('caches repeat lookups for the same area', async () => {
    urls.length = 0;
    const g = mk(() => json(200, { distances: [[0, 1000, 2000]] }));
    await g.roadKm(o, dests); await g.roadKm({ lat: 6.50004, lon: 3.35004 }, dests);
    expect(urls.length).toBe(1);
  });
  it('returns null (so routing falls back to straight-line) on an HTTP error, a timeout-style failure, an unreachable stop, or a bad shape, and never leaks the token', async () => {
    expect(await mk(() => json(401, {})).roadKm(o, dests)).toBeNull();
    expect(await mk(() => { throw new Error('boom TOKEN-ABC'); }).roadKm(o, dests)).toBeNull();
    expect(await mk(() => json(200, { distances: [[0, null, 5000]] })).roadKm(o, dests)).toBeNull();
    expect(await mk(() => json(200, { distances: [[0, 5000]] })).roadKm(o, dests)).toBeNull();
    expect(await mk(() => json(200, {})).roadKm(o, dests)).toBeNull();
    expect(await mk(() => json(200, {})).roadKm({ lat: 99, lon: 0 }, dests)).toBeNull();
    const many = Array.from({ length: 25 }, (_, i) => ({ id: String(i), point: { lat: 6.5, lon: 3.3 } }));
    expect(await mk(() => json(200, {})).roadKm(o, many)).toBeNull();                   // over the Matrix limit: never guess
  });
  it('geocodes Nigerian addresses to places and drops malformed results', async () => {
    urls.length = 0;
    const g = mk(() => json(200, { features: [
      { geometry: { coordinates: [3.35, 6.6] }, properties: { full_address: '3 Pharmacy Road, Ikeja, Lagos, Nigeria' } },
      { geometry: { coordinates: [999, 6.6] }, properties: { full_address: 'impossible' } },
      { geometry: {}, properties: { full_address: 'no coordinates' } },
    ] }));
    expect(await g.geocode('3 Pharmacy Road Ikeja')).toEqual([{ lat: 6.6, lon: 3.35, label: '3 Pharmacy Road, Ikeja, Lagos, Nigeria' }]);
    const u = new URL(urls[0]); expect(u.pathname).toBe('/search/geocode/v6/forward'); expect(u.searchParams.get('country')).toBe('ng');
    expect(await g.geocode('ab')).toEqual([]);
    await expect(mk(() => json(500, {})).geocode('3 Pharmacy Road')).rejects.toThrow(/status 500$/);
  });
});

describe('routing and address lookup with a maps provider', () => {
  let h: Harness;
  const calls: { origin: unknown; ids: string[] }[] = [];
  const fake: GeoProvider & { km: Record<string, number> | null; partial: boolean; places: Place[]; fail: boolean } = {
    name: 'fake-maps', live: true, km: null, partial: false, places: [{ lat: 6.6, lon: 3.35, label: '3 Pharmacy Road, Ikeja, Lagos' }], fail: false,
    async roadKm(origin, dests) { calls.push({ origin, ids: dests.map((d) => d.id) }); if (!this.km) return null; const out: Record<string, number> = {}; for (const d of dests) if (this.km[d.id] !== undefined || !this.partial) out[d.id] = this.km[d.id] ?? 900; return out; },
    async geocode() { if (this.fail) throw new Error('down'); return this.places; },
  };
  beforeAll(async () => { h = await bootApp({ geo: fake }); });
  afterAll(async () => { await h.close(); });
  const http = () => request(h.app.getHttpServer());
  const today = () => lagosToday();
  async function as(roles: string[], factors = ['otp', 'mfa']) {
    const u = await seedUser(h, roles); const s = await h.app.get(SessionService).create(u.id, factors, null);
    const auth = { Authorization: `Bearer ${s.token}` };
    if (roles.length === 1 && roles[0] !== 'member') await http().post('/api/v1/auth/role/switch').set(auth).send({ role: roles[0] });
    return { id: u.id, auth };
  }
  let n = 0;
  async function pharmacy(nm: { auth: Record<string, string> }, lat: number) {
    const id = (await http().post('/api/v1/network/pharmacies').set(nm.auth).send({ name: `Geo Pharmacy ${++n}`, licenceNo: `GE-${Date.now()}-${n}`, licenceExpiresOn: addDays(today(), 365), addressText: '5 Road', state: 'Lagos', lat, lon: 3.35 }).expect(201)).body.id as string;
    await http().post(`/api/v1/network/pharmacies/${id}/verify-credentials`).set(nm.auth).expect(200);
    await http().post(`/api/v1/network/pharmacies/${id}/agreement`).set(nm.auth).send({ termsVersion: 'terms-v1', signedByName: 'P. Pharmacist', signedOn: today(), validUntil: addDays(today(), 365), evidenceRef: 'DOC' }).expect(200);
    return id;
  }

  it('picks by road distance when the provider answers, and says so; falls back to straight-line when it does not', async () => {
    const nm = await as(['network_manager']);
    const base = Math.round((60 + Math.random() * 25) * 100) / 100;                      // random remote latitude per run: earlier runs' pharmacies stay out of range
    const crow = await pharmacy(nm, base + 0.01), drive = await pharmacy(nm, base + 0.03);
    const m = await as(['member'], ['otp']);
    const near = () => http().get(`/api/v1/members/me/pharmacies/nearby?lat=${base}&lon=3.35`).set(m.auth).expect(200);
    fake.km = null;
    let r = (await near()).body;
    expect(r.distanceBasis).toBe('straight_line'); expect(r.chosen.id).toBe(crow);
    fake.km = { [crow]: 14.2, [drive]: 4.4 };
    calls.length = 0;
    r = (await near()).body;
    expect(r.distanceBasis).toBe('road'); expect(r.chosen).toMatchObject({ id: drive, distanceKm: 4.4 }); expect(r.note).toMatch(/by road/);
    expect(calls[0].ids).toEqual(expect.arrayContaining([crow, drive]));
    fake.km = { [crow]: 14.2 }; fake.partial = true;                                  // incomplete answer: never mixed
    r = (await near()).body;
    expect(r.distanceBasis).toBe('straight_line'); expect(r.chosen.id).toBe(crow);
    fake.partial = false;
  });

  it('address lookup returns places for a signed-in member, is audited without the address text, and is closed to others', async () => {
    const m = await as(['member'], ['otp']);
    const r = (await http().post('/api/v1/members/me/address/lookup').set(m.auth).send({ query: '3 Pharmacy Road Ikeja' }).expect(200)).body;
    expect(r).toEqual({ available: true, places: fake.places });
    const a = await h.owner.query(`SELECT metadata::text m FROM audit_events WHERE action='member.address_lookup' AND actor_user_id=$1`, [m.id]);
    expect(a.rowCount).toBe(1); expect(a.rows[0].m).not.toMatch(/pharmacy road/i);
    await http().post('/api/v1/members/me/address/lookup').set(m.auth).send({ query: 'ab' }).expect(400);
    await http().post('/api/v1/members/me/address/lookup').send({ query: '3 Pharmacy Road' }).expect(401);
    await http().post('/api/v1/members/me/address/lookup').set((await as(['triage_nurse'])).auth).send({ query: '3 Pharmacy Road' }).expect(403);
    fake.fail = true;
    await http().post('/api/v1/members/me/address/lookup').set(m.auth).send({ query: '3 Pharmacy Road Ikeja' }).expect(503);
    fake.fail = false;
  });

  it('is rate limited per member', async () => {
    const m = await as(['member'], ['otp']);
    for (let i = 0; i < 10; i++) await http().post('/api/v1/members/me/address/lookup').set(m.auth).send({ query: `${i} Pharmacy Road` }).expect(200);
    await http().post('/api/v1/members/me/address/lookup').set(m.auth).send({ query: '11 Pharmacy Road' }).expect(429);
  });
});
