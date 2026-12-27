/**
 * Pharmacy routing (sponsor decision 2026-11-25): the nearest eligible pharmacy is chosen automatically; the patient may
 * name a preferred one, which wins whenever it is eligible. Pure and deterministic so every choice can be explained and
 * replayed. Straight-line distance is used until a maps provider is supplied (finding F-61).
 */
export interface GeoPoint { lat: number; lon: number }

/** Opening hours in minutes after midnight, Africa/Lagos, per weekday "0" (Sunday) to "6" (Saturday). null = open 24 hours. */
export type OpeningHours = Record<string, [number, number] | null> | null;

export interface PharmacyCandidate {
  id: string;
  location: GeoPoint;
  status: 'applied' | 'under_review' | 'agreement_pending' | 'active' | 'suspended' | 'rejected';
  licenceExpiresOn: string;                    // YYYY-MM-DD
  agreementValidUntil: string | null;          // YYYY-MM-DD
  controlledAuthorisedUntil: string | null;    // YYYY-MM-DD; null = no authorisation
  hours: OpeningHours;
  acceptsAfterHours: boolean;
}

export type ExclusionReason =
  | 'NOT_ACTIVE' | 'LICENCE_EXPIRED' | 'AGREEMENT_INVALID' | 'NO_CONTROLLED_AUTHORISATION' | 'CLOSED' | 'TOO_FAR';

export interface RouteRequest {
  patient: GeoPoint;
  /** Lagos calendar date, weekday and minutes since midnight at the moment of routing. */
  today: string;
  weekday: number;
  minuteOfDay: number;
  needsControlledAuthorisation: boolean;
  preferredPharmacyId?: string | null;
  maxKm: number;
  /**
   * Optional road distances in km, by pharmacy id, from a maps provider. Used per pharmacy when present, otherwise straight-line.
   * The caller must supply a value for every pharmacy that could be chosen, so the two measures are never mixed when ranking
   * (road distance is never shorter than straight-line, so mixing would unfairly favour the pharmacy with the shorter measure).
   */
  roadKm?: Record<string, number>;
}
export interface RankedPharmacy { id: string; distanceKm: number; reason: 'patient_preference' | 'nearest' | 'next_nearest' }
export interface RouteResult {
  /** How distances were measured for this decision. */
  distanceBasis: 'road' | 'straight_line';
  chosen: RankedPharmacy | null;
  alternatives: RankedPharmacy[];
  excluded: { id: string; reasons: ExclusionReason[]; distanceKm: number }[];
  /** Set when the patient named a pharmacy that could not be used, so the UI can say why. */
  preferenceNotUsed?: { id: string; reasons: ExclusionReason[] };
}

const round = (n: number) => Math.round(n * 100) / 100;

export function distanceKm(a: GeoPoint, b: GeoPoint): number {
  const R = 6371, rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function validPoint(p: GeoPoint): boolean {
  return Number.isFinite(p.lat) && Number.isFinite(p.lon) && p.lat >= -90 && p.lat <= 90 && p.lon >= -180 && p.lon <= 180;
}

export function isOpen(hours: OpeningHours, weekday: number, minuteOfDay: number): boolean {
  if (hours === null) return true;
  const day = hours[String(weekday)];
  return !!day && minuteOfDay >= day[0] && minuteOfDay < day[1];
}

export function exclusionReasons(p: PharmacyCandidate, r: RouteRequest, km: number): ExclusionReason[] {
  const out: ExclusionReason[] = [];
  if (p.status !== 'active') out.push('NOT_ACTIVE');
  if (p.licenceExpiresOn < r.today) out.push('LICENCE_EXPIRED');
  if (!p.agreementValidUntil || p.agreementValidUntil < r.today) out.push('AGREEMENT_INVALID');
  if (r.needsControlledAuthorisation && (!p.controlledAuthorisedUntil || p.controlledAuthorisedUntil < r.today)) out.push('NO_CONTROLLED_AUTHORISATION');
  if (!p.acceptsAfterHours && !isOpen(p.hours, r.weekday, r.minuteOfDay)) out.push('CLOSED');
  if (km > r.maxKm) out.push('TOO_FAR');
  return out;
}

export function routePharmacy(candidates: PharmacyCandidate[], r: RouteRequest): RouteResult {
  const eligible: RankedPharmacy[] = [];
  const excluded: RouteResult['excluded'] = [];
  // Road distances are used only if they cover every pharmacy that passes the non-distance checks; otherwise all are straight-line.
  const nonDistance = candidates.filter((p) => exclusionReasons(p, { ...r, maxKm: Infinity }, 0).length === 0);
  const road = r.roadKm && nonDistance.every((p) => Number.isFinite(r.roadKm![p.id]) && r.roadKm![p.id] >= 0) ? r.roadKm : undefined;
  for (const p of candidates) {
    const km = road && Number.isFinite(road[p.id]) ? road[p.id] : distanceKm(r.patient, p.location);
    const reasons = exclusionReasons(p, r, km);
    if (reasons.length) excluded.push({ id: p.id, reasons, distanceKm: round(km) });
    else eligible.push({ id: p.id, distanceKm: round(km), reason: 'nearest' });
  }
  // Nearest first; ties broken by id so the result never depends on input order.
  const byDistance = (a: { distanceKm: number; id: string }, b: { distanceKm: number; id: string }) => a.distanceKm - b.distanceKm || (a.id < b.id ? -1 : 1);
  eligible.sort(byDistance);
  excluded.sort(byDistance);

  const result: RouteResult = { distanceBasis: road ? 'road' : 'straight_line', chosen: null, alternatives: [], excluded };
  const pref = r.preferredPharmacyId ? eligible.find((e) => e.id === r.preferredPharmacyId) : undefined;
  if (r.preferredPharmacyId && !pref) {
    const ex = excluded.find((e) => e.id === r.preferredPharmacyId);
    result.preferenceNotUsed = { id: r.preferredPharmacyId, reasons: ex?.reasons ?? ['NOT_ACTIVE'] };
  }
  const rest = eligible.filter((e) => e !== pref).map((e, i) => ({ ...e, reason: (i === 0 && !pref ? 'nearest' : 'next_nearest') as RankedPharmacy['reason'] }));
  if (pref) { result.chosen = { ...pref, reason: 'patient_preference' }; result.alternatives = rest; }
  else { result.chosen = rest[0] ?? null; result.alternatives = rest.slice(1); }
  return result;
}
