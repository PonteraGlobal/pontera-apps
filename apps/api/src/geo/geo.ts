import { GeoPoint, validPoint } from '@pontera/shared';

export interface Place { lat: number; lon: number; label: string; approximate?: boolean }
export interface GeoProvider {
  readonly name: string;
  readonly live: boolean;
  /**
   * Road distance in km from `origin` to each destination (driving). Returns null if the provider is unavailable or cannot answer;
   * callers then use straight-line distance. Only coordinates are sent: no names, ids or addresses.
   */
  roadKm(origin: GeoPoint, dests: { id: string; point: GeoPoint }[]): Promise<Record<string, number> | null>;
  /** Address text to candidate places in Nigeria. The address text IS sent to the provider, so call this only on a member's explicit request. */
  geocode(query: string, opts?: { proximity?: GeoPoint }): Promise<Place[]>;
}

/** No maps provider configured: callers use straight-line distance and members use their phone's location. */
export class NullGeo implements GeoProvider {
  readonly name = 'none'; readonly live = false;
  async roadKm() { return null; }
  async geocode() { return [] as Place[]; }
}

const MATRIX_MAX = 24;   // Mapbox Matrix API accepts 25 coordinates per request: 1 origin + 24 destinations

/** Mapbox Matrix (driving) and Geocoding v6. Token is read from the environment and never logged or echoed in errors. */
export class MapboxGeo implements GeoProvider {
  readonly name = 'mapbox'; readonly live = true;
  private cache = new Map<string, { at: number; km: Record<string, number> }>();
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly base = 'https://api.mapbox.com',
    private readonly timeoutMs = 3000,
    private readonly cacheMs = 10 * 60_000,
  ) {}

  private async get<T>(path: string, params: Record<string, string>, timeoutMs = this.timeoutMs): Promise<T> {
    const qs = new URLSearchParams({ ...params, access_token: this.token });
    const res = await this.fetchImpl(`${this.base}${path}?${qs}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`mapbox ${path.split('/').slice(0, 3).join('/')} failed with status ${res.status}`);
    return (await res.json()) as T;
  }

  async roadKm(origin: GeoPoint, dests: { id: string; point: GeoPoint }[]): Promise<Record<string, number> | null> {
    if (!dests.length || !validPoint(origin)) return null;
    if (dests.length > MATRIX_MAX) return null;                    // the caller shortlists; never guess for more
    // Cache on the origin rounded to ~100 m plus the destination set: repeated lookups for one area cost nothing.
    const key = `${origin.lat.toFixed(3)},${origin.lon.toFixed(3)}|${dests.map((d) => `${d.id}@${d.point.lat.toFixed(5)},${d.point.lon.toFixed(5)}`).sort().join(';')}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.cacheMs) return hit.km;
    try {
      const coords = [origin, ...dests.map((d) => d.point)].map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
      const j = await this.get<{ distances?: (number | null)[][] }>(`/directions-matrix/v1/mapbox/driving/${coords}`, { sources: '0', annotations: 'distance' });
      const row = j.distances?.[0];
      if (!row || row.length !== dests.length + 1) return null;
      const km: Record<string, number> = {};
      for (let i = 0; i < dests.length; i++) {
        const m = row[i + 1];
        if (typeof m !== 'number' || !Number.isFinite(m) || m < 0) return null;    // unreachable by road: do not guess, use straight-line for all
        km[dests[i].id] = Math.round(m / 10) / 100;
      }
      if (this.cache.size > 500) this.cache.clear();
      this.cache.set(key, { at: Date.now(), km });
      return km;
    } catch { return null; }
  }

  async geocode(query: string, opts: { proximity?: GeoPoint } = {}): Promise<Place[]> {
    const q = query.trim().slice(0, 200);
    if (q.length < 4) return [];
    const j = await this.get<{ features?: { geometry?: { coordinates?: number[] }; properties?: { full_address?: string; name?: string; place_formatted?: string } }[] }>(
      '/search/geocode/v6/forward', {
        q, country: 'ng', limit: '5', language: 'en',
        // Someone in Osogbo is more likely to mean Osogbo: bias results toward the state they chose (ranking only; nothing is hidden by it).
        ...(opts.proximity && validPoint(opts.proximity) ? { proximity: `${opts.proximity.lon.toFixed(4)},${opts.proximity.lat.toFixed(4)}` } : {}),
      }, 8000);                                                  // a person is waiting on this answer: allow longer than the routing calls
    const out: Place[] = [];
    for (const f of j.features ?? []) {
      const [lon, lat] = f.geometry?.coordinates ?? [];
      if (typeof lat !== 'number' || typeof lon !== 'number' || !validPoint({ lat, lon })) continue;
      const label = f.properties?.full_address ?? [f.properties?.name, f.properties?.place_formatted].filter(Boolean).join(', ');
      if (label) out.push({ lat, lon, label: label.slice(0, 200) });
    }
    return out;
  }
}
