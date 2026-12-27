import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PoolClient } from 'pg';
import { OpeningHours, PharmacyCandidate, RouteRequest, RouteResult, distanceKm, exclusionReasons, routePharmacy, validPoint } from '@pontera/shared';
import { DB, GEO } from '../common/tokens';
import { GeoProvider } from '../geo/geo';
import { Db } from '../db/db.service';
import { AuditService } from '../audit/audit.service';
import { lagosToday } from '../members/members.controller';

/** Placeholder radius until the network and delivery economics are known (finding F-61). */
export const MAX_ROUTING_KM = 25;

export interface NewPharmacy {
  name: string; licenceNo: string; licenceExpiresOn: string; addressText: string; state: string;
  lat: number; lon: number; hours?: OpeningHours; acceptsAfterHours?: boolean;
}

interface PharmacyRow {
  id: string; name: string; address_text: string; state: string; lat: number; lon: number; status: PharmacyCandidate['status'];
  licence_expires_on: string; hours: OpeningHours; accepts_after_hours: boolean; controlled_until: string | null; agreement_until: string | null;
}

/** Calendar date, weekday and minute of day in Africa/Lagos (UTC+1, no DST). */
export function lagosClock(now = Date.now()) {
  const d = new Date(now + 3_600_000);
  return { today: d.toISOString().slice(0, 10), weekday: d.getUTCDay(), minuteOfDay: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

@Injectable()
export class NetworkService {
  constructor(@Inject(DB) private readonly db: Db, private readonly audit: AuditService, @Inject(GEO) private readonly geo: GeoProvider) {}

  private async record(c: PoolClient, userId: string, action: string, pharmacyId: string, metadata: Record<string, unknown> = {}) {
    await this.audit.record({ actorUserId: userId, actorRole: 'network_manager', action, resourceType: 'pharmacy', resourceId: pharmacyId, outcome: 'success', metadata }, c);
  }

  async apply(userId: string, p: NewPharmacy) {
    if (!validPoint({ lat: p.lat, lon: p.lon })) throw new BadRequestException('invalid coordinates');
    if (p.licenceExpiresOn < lagosToday()) throw new BadRequestException('licence has already expired');
    return this.db.tx(async (c) => {
      try {
        const r = await c.query<{ id: string }>(
          `INSERT INTO pharmacies(name, licence_no, licence_expires_on, address_text, state, lat, lon, hours, accepts_after_hours, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10) RETURNING id`,
          [p.name, p.licenceNo, p.licenceExpiresOn, p.addressText, p.state, p.lat, p.lon, p.hours === undefined ? null : JSON.stringify(p.hours), p.acceptsAfterHours ?? false, userId]);
        await this.record(c, userId, 'network.pharmacy_applied', r.rows[0].id, { licenceNo: p.licenceNo });
        return { id: r.rows[0].id, status: 'applied' };
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw new ConflictException('a pharmacy with that licence number already exists');
        throw e;
      }
    }, { userId });
  }

  list(userId: string) {
    return this.db.tx((c) => c.query(
      `SELECT p.id, p.name, p.licence_no AS "licenceNo", to_char(p.licence_expires_on,'YYYY-MM-DD') AS "licenceExpiresOn", p.state, p.status, p.status_reason AS "statusReason",
              (p.credentials_verified_at IS NOT NULL) AS "credentialsVerified",
              to_char(p.controlled_authorised_until,'YYYY-MM-DD') AS "controlledAuthorisedUntil",
              (SELECT to_char(max(a.valid_until),'YYYY-MM-DD') FROM pharmacy_agreements a WHERE a.pharmacy_id = p.id) AS "agreementValidUntil"
       FROM pharmacies p ORDER BY p.created_at DESC LIMIT 500`).then((r) => r.rows), { userId });
  }

  /** Network manager confirms the licence is genuine (checked outside the system) and records who did. */
  async verifyCredentials(userId: string, id: string) {
    return this.db.tx(async (c) => {
      const row = (await c.query<{ status: string; expired: boolean }>(
        `SELECT status, licence_expires_on < $2::date AS expired FROM pharmacies WHERE id=$1 FOR UPDATE`, [id, lagosToday()])).rows[0];
      if (!row) throw new NotFoundException();
      if (row.expired) throw new BadRequestException('licence has expired');
      if (!['applied', 'under_review'].includes(row.status)) throw new ConflictException(`cannot verify a pharmacy that is ${row.status}`);
      // If the agreement was recorded first, verification completes onboarding; otherwise we wait for the agreement.
      const hasAgreement = (await c.query('SELECT 1 FROM pharmacy_agreements WHERE pharmacy_id=$1 AND valid_until >= $2::date', [id, lagosToday()])).rowCount! > 0;
      const status = hasAgreement ? 'active' : 'agreement_pending';
      await c.query(`UPDATE pharmacies SET credentials_verified_by=$2, credentials_verified_at=now(), status=$3, status_reason=NULL WHERE id=$1`, [id, userId, status]);
      await this.record(c, userId, 'network.credentials_verified', id, { becameActive: status === 'active' });
      return { status };
    }, { userId });
  }

  async recordAgreement(userId: string, id: string, a: { termsVersion: string; signedByName: string; signedOn: string; validUntil: string; evidenceRef: string }) {
    return this.db.tx(async (c) => {
      const row = (await c.query<{ status: string }>('SELECT status FROM pharmacies WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!row) throw new NotFoundException();
      if (['rejected'].includes(row.status)) throw new ConflictException('pharmacy was rejected');
      if (a.validUntil <= a.signedOn) throw new BadRequestException('validUntil must be after signedOn');
      if (a.validUntil < lagosToday()) throw new BadRequestException('agreement has already expired');
      await c.query(`INSERT INTO pharmacy_agreements(pharmacy_id, terms_version, signed_by_name, signed_on, valid_until, evidence_ref, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, a.termsVersion, a.signedByName, a.signedOn, a.validUntil, a.evidenceRef, userId]);
      let status = row.status;
      if (row.status === 'agreement_pending') {   // credentials were verified first, so the agreement completes onboarding
        await c.query(`UPDATE pharmacies SET status='active' WHERE id=$1`, [id]);
        status = 'active';
      }
      await this.record(c, userId, 'network.agreement_recorded', id, { termsVersion: a.termsVersion, validUntil: a.validUntil, becameActive: status === 'active' });
      return { status };
    }, { userId });
  }

  async authoriseControlled(userId: string, id: string, ref: string, validUntil: string) {
    if (validUntil < lagosToday()) throw new BadRequestException('authorisation has already expired');
    return this.db.tx(async (c) => {
      const row = (await c.query<{ v: Date | null }>('SELECT credentials_verified_at AS v FROM pharmacies WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!row) throw new NotFoundException();
      if (!row.v) throw new ConflictException('verify the pharmacy credentials first');
      await c.query('UPDATE pharmacies SET controlled_authorised_until=$2, controlled_authorisation_ref=$3 WHERE id=$1', [id, validUntil, ref]);
      await this.record(c, userId, 'network.controlled_authorised', id, { validUntil });
      return { controlledAuthorisedUntil: validUntil };
    }, { userId });
  }

  async suspend(userId: string, id: string, reason: string) {
    return this.db.tx(async (c) => {
      const r = await c.query(`UPDATE pharmacies SET status='suspended', status_reason=$2 WHERE id=$1 AND status IN ('active','agreement_pending','under_review','applied') RETURNING id`, [id, reason]);
      if (!r.rowCount) throw new ConflictException('pharmacy not found or cannot be suspended');
      await this.record(c, userId, 'network.suspended', id, { reason });
      return { status: 'suspended' };
    }, { userId });
  }

  async reactivate(userId: string, id: string, reason: string) {
    return this.db.tx(async (c) => {
      const cur = (await c.query('SELECT 1 FROM pharmacies WHERE id=$1 AND status=\'suspended\' FOR UPDATE', [id])).rowCount;
      if (!cur) throw new ConflictException('pharmacy not found or not suspended');
      try { await c.query(`UPDATE pharmacies SET status='active', status_reason=$2 WHERE id=$1`, [id, reason]); }
      catch (e) { throw new ConflictException((e as Error).message); }   // the database refuses expired licence or agreement
      await this.record(c, userId, 'network.reactivated', id, { reason });
      return { status: 'active' };
    }, { userId });
  }

  /**
   * Route a patient to a pharmacy. The patient's coordinates are used for this call only and are never stored here.
   * The agreement end date comes from a narrow definer function, because members may not read the agreements table.
   */
  /** Shared by patient lookups and prescription routing. Runs inside the caller's transaction (and so their row-level security). */
  async choose(c: PoolClient, loc: { lat: number; lon: number }, o: { needsControlled: boolean; preferredId: string | null; excludeIds?: string[] }) {
    const clock = lagosClock();
    const rows = (await c.query<PharmacyRow>(
      `SELECT p.id, p.name, p.address_text, p.state, p.lat, p.lon, p.status, to_char(p.licence_expires_on,'YYYY-MM-DD') AS licence_expires_on,
              p.hours, p.accepts_after_hours, to_char(p.controlled_authorised_until,'YYYY-MM-DD') AS controlled_until,
              to_char(pharmacy_agreement_until(p.id),'YYYY-MM-DD') AS agreement_until
       FROM pharmacies p WHERE p.status='active'`)).rows.filter((r) => !(o.excludeIds ?? []).includes(r.id));
    const cands: PharmacyCandidate[] = rows.map((r) => ({
      id: r.id, location: { lat: r.lat, lon: r.lon }, status: r.status, licenceExpiresOn: r.licence_expires_on, agreementValidUntil: r.agreement_until,
      controlledAuthorisedUntil: r.controlled_until, hours: r.hours, acceptsAfterHours: r.accepts_after_hours,
    }));
    const req: RouteRequest = {
      patient: loc, ...clock, needsControlledAuthorisation: o.needsControlled,
      preferredPharmacyId: o.preferredId && !(o.excludeIds ?? []).includes(o.preferredId) ? o.preferredId : null, maxKm: MAX_ROUTING_KM,
    };
    // Road distance: ask the maps provider about the nearest pharmacies that pass every non-distance check (it takes at most 24),
    // and route among just those plus the ones already excluded. Any provider failure means straight-line for everyone.
    let candidates = cands, roadKm: Record<string, number> | undefined;
    if (this.geo.live) {
      const ok = cands.filter((p) => exclusionReasons(p, { ...req, maxKm: Infinity }, 0).length === 0)
        .sort((a, b) => distanceKm(loc, a.location) - distanceKm(loc, b.location) || (a.id < b.id ? -1 : 1));
      const shortlist = ok.slice(0, 24);
      if (shortlist.length) {
        roadKm = (await this.geo.roadKm(loc, shortlist.map((p) => ({ id: p.id, point: p.location })))) ?? undefined;
        if (roadKm) { const keep = new Set(shortlist.map((p) => p.id)); candidates = cands.filter((p) => keep.has(p.id) || !ok.includes(p)); }
      }
    }
    const result: RouteResult = routePharmacy(candidates, { ...req, roadKm });
    return { result, info: new Map(rows.map((r) => [r.id, r])) };
  }

  /**
   * Route a patient to a pharmacy. The patient's coordinates are used for this call only and are never stored here.
   * The agreement end date comes from a narrow definer function, because members may not read the agreements table.
   */
  async routeFor(userId: string, loc: { lat: number; lon: number }, needsControlled: boolean) {
    if (!validPoint(loc)) throw new BadRequestException('invalid coordinates');
    return this.db.tx(async (c) => {
      const pref = (await c.query<{ pharmacy_id: string }>('SELECT pharmacy_id FROM preferred_pharmacies WHERE member_user_id=$1', [userId])).rows[0]?.pharmacy_id ?? null;
      const { result, info } = await this.choose(c, loc, { needsControlled, preferredId: pref });
      const view = (x: { id: string; distanceKm: number; reason: string }) => ({
        id: x.id, name: info.get(x.id)?.name, addressText: info.get(x.id)?.address_text, state: info.get(x.id)?.state, distanceKm: x.distanceKm, reason: x.reason,
      });
      return {
        chosen: result.chosen ? view(result.chosen) : null,
        alternatives: result.alternatives.map(view),
        preferenceNotUsed: result.preferenceNotUsed ? { reasons: result.preferenceNotUsed.reasons } : null,
        maxKm: MAX_ROUTING_KM,
        distanceBasis: result.distanceBasis,
        note: `${result.distanceBasis === 'road' ? 'Distance by road' : 'Straight-line distance'}; the nearest eligible pharmacy is chosen unless you picked a preferred one that can serve you.`,
      };
    }, { userId });
  }

  async setPreferred(userId: string, pharmacyId: string | null) {
    return this.db.tx(async (c) => {
      if (pharmacyId === null) { await c.query('DELETE FROM preferred_pharmacies WHERE member_user_id=$1', [userId]); return { preferredPharmacyId: null }; }
      const ok = (await c.query(`SELECT 1 FROM pharmacies WHERE id=$1 AND status='active'`, [pharmacyId])).rowCount;
      if (!ok) throw new NotFoundException('pharmacy not available');
      await c.query(`INSERT INTO preferred_pharmacies(member_user_id, pharmacy_id) VALUES ($1,$2)
                     ON CONFLICT (member_user_id) DO UPDATE SET pharmacy_id=EXCLUDED.pharmacy_id, updated_at=now()`, [userId, pharmacyId]);
      await this.audit.record({ actorUserId: userId, actorRole: 'member', action: 'member.preferred_pharmacy_set', resourceType: 'pharmacy', resourceId: pharmacyId, outcome: 'success' }, c);
      return { preferredPharmacyId: pharmacyId };
    }, { userId });
  }

  async getPreferred(userId: string) {
    const r = await this.db.tx((c) => c.query<{ pharmacy_id: string }>('SELECT pharmacy_id FROM preferred_pharmacies WHERE member_user_id=$1', [userId]), { userId });
    return { preferredPharmacyId: r.rows[0]?.pharmacy_id ?? null };
  }
}
