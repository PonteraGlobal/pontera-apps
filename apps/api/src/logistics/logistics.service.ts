import { BadRequestException, ConflictException, ForbiddenException, HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PoolClient } from 'pg';
import { randomInt, randomUUID } from 'crypto';
import { Role, ageOn, evaluateBenefit, evaluatePrescription, missingFactors, validPoint, DispensingDecision, NG_STATES, NG_STATE_NAMES, ASSOCIATIONS, SEX_VALUES, ContributionInterval } from '@pontera/shared';
import { COURIER, CRYPTO, DB, ENV } from '../common/tokens';
import { Env } from '../config/env';
import { Db } from '../db/db.service';
import { FieldCrypto, hmacHex } from '../common/crypto';
import { AuditService } from '../audit/audit.service';
import { Principal } from '../auth/session.service';
import { NetworkService } from '../network/network.service';
import { DispensingPolicyService } from '../network/dispensing-policy.service';
import { lagosToday, rulesForVersion } from '../members/members.controller';
import { CourierProvider } from './courier';
import { enqueueNotify } from '../notify/enqueue';
import { LicenceService } from '../clinical/licence.controller';

export interface Item { name: string; dose: string; instructions: string }
export interface Address { addressText: string; lat: number; lon: number; approximate?: boolean }
export interface RegistrationInput { fullName: string; dateOfBirth: string; sex: (typeof SEX_VALUES)[number]; state: string; town: string; occupation: string; association: string }
export interface ProfileInput { dateOfBirth?: string; address?: Address; registration?: RegistrationInput; contribution?: { interval: ContributionInterval; amountKobo: number } }
type Outcome = 'delivered' | 'picked_up' | 'failed' | 'duplicate_event' | 'unknown_reference' | 'invalid_transition' | 'code_mismatch' | 'proof_incomplete' | 'locked';

/** Handover codes are hashed with a server key; the courier sends the code the patient reads out. */
const codeHash = (key: string, code: string) => hmacHex(key, `handover:${code}`);

/** Days a pick-up order is held before the pharmacy may take it back. Placeholder from comparable services (15 to 30 days). */
export const RETURN_HOLD_DAYS = 15;

@Injectable()
export class LogisticsService {
  constructor(
    @Inject(DB) private readonly db: Db, @Inject(CRYPTO) private readonly crypto: FieldCrypto, @Inject(ENV) private readonly env: Env,
    @Inject(COURIER) readonly courier: CourierProvider,
    private readonly audit: AuditService, private readonly network: NetworkService, private readonly policies: DispensingPolicyService, private readonly licences: LicenceService,
  ) {}

  private clinicalAudit(c: PoolClient, p: { userId: string }, role: string, action: string, id: string, metadata: Record<string, unknown> = {}, outcome: 'success' | 'denied' | 'error' = 'success') {
    return this.audit.record({ actorUserId: p.userId, actorRole: role, action, resourceType: 'prescription', resourceId: id, outcome, retentionClass: 'clinical_access', metadata }, c);
  }

  // ------------------------------------------------------------------ member profile and first-time registration
  async setProfile(userId: string, b: ProfileInput) {
    const today = lagosToday();
    const dob = b.registration?.dateOfBirth ?? b.dateOfBirth;
    if (dob !== undefined && (dob > today || ageOn(dob, today) > 120)) throw new BadRequestException('dateOfBirth is not plausible');
    if (b.address && !validPoint(b.address)) throw new BadRequestException('invalid coordinates');
    const r = b.registration;
    if (r) {
      if (!NG_STATE_NAMES.includes(r.state)) throw new BadRequestException('choose a state from the list');
      if (!(ASSOCIATIONS as readonly string[]).includes(r.association)) throw new BadRequestException('choose a group from the list');
    }
    const routed = await this.db.tx(async (c) => {
      await c.query(`INSERT INTO member_profiles(user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [userId]);
      if (dob !== undefined) await c.query('UPDATE member_profiles SET date_of_birth=$2, updated_at=now() WHERE user_id=$1', [userId, dob]);
      if (r) await c.query(
        `UPDATE member_profiles SET full_name_enc=$2, sex=$3, home_state=$4, home_town=$5, occupation=$6, association=$7, registered_at=COALESCE(registered_at, now()), updated_at=now() WHERE user_id=$1`,
        [userId, this.crypto.encrypt(r.fullName, `profile:${userId}:name`), r.sex, r.state, r.town, r.occupation, r.association]);
      if (b.contribution) await c.query('UPDATE member_profiles SET contribution_interval=$2, contribution_amount_kobo=$3, updated_at=now() WHERE user_id=$1', [userId, b.contribution.interval, b.contribution.amountKobo]);
      let routed = 0;
      if (b.address) {
        await c.query('UPDATE member_profiles SET address_enc=$2, updated_at=now() WHERE user_id=$1', [userId, this.crypto.encrypt(JSON.stringify(b.address), `profile:${userId}`)]);
        routed = await this.routeWaitingForAddress(c, userId, b.address);
      }
      await this.audit.record({ actorUserId: userId, actorRole: 'member', action: r ? 'member.registered' : 'member.profile_updated', resourceType: 'member_profile', resourceId: userId, outcome: 'success', metadata: { fields: Object.keys(b), prescriptionsRouted: routed } }, c);
      return routed;
    }, { userId });
    return { ...(await this.getProfile(userId)), prescriptionsRouted: routed };
  }

  /** The patient has just given their address: send every prescription that was waiting for it to the nearest pharmacy. */
  private async routeWaitingForAddress(c: PoolClient, userId: string, address: Address): Promise<number> {
    const waiting = (await c.query<{ id: string; controlled: boolean; declined: string[] }>(
      `SELECT id, controlled, declined_pharmacy_ids AS declined FROM prescriptions WHERE member_user_id=$1 AND status='awaiting_address' AND expires_at > now()`, [userId])).rows;
    if (!waiting.length) return 0;
    const preferred = (await c.query<{ pharmacy_id: string }>('SELECT pharmacy_id FROM preferred_pharmacies WHERE member_user_id=$1', [userId])).rows[0]?.pharmacy_id ?? null;
    let n = 0;
    for (const w of waiting) {
      const route = await this.routeInTx(c, w.id, address, w.controlled, preferred, w.declined);
      const ok = (await c.query<{ ok: boolean }>('SELECT rx_member_address($1,$2,$3,$4,$5) AS ok',
        [w.id, this.crypto.encrypt(JSON.stringify(address), `rx:${w.id}:dropoff`), route.status, route.pharmacyId, route.reason])).rows[0].ok;
      if (ok) { await this.afterRoute(c, w.id, route); n++; }
    }
    return n;
  }

  async getProfile(userId: string) {
    const r = await this.db.tx((c) => c.query<{ dob: string | null; address_enc: Buffer | null; full_name_enc: Buffer | null; sex: string | null; home_state: string | null; home_town: string | null; occupation: string | null; association: string | null; ci: string | null; ca: string | null; registered_at: string | null }>(
      `SELECT to_char(date_of_birth,'YYYY-MM-DD') AS dob, address_enc, full_name_enc, sex, home_state, home_town, occupation, association,
              contribution_interval AS ci, contribution_amount_kobo AS ca, registered_at FROM member_profiles WHERE user_id=$1`, [userId]), { userId });
    const row = r.rows[0];
    return {
      dateOfBirth: row?.dob ?? null,
      address: row?.address_enc ? (JSON.parse(this.crypto.decrypt(row.address_enc, `profile:${userId}`)) as Address) : null,
      registered: !!row?.registered_at,
      registration: row?.registered_at ? {
        fullName: row.full_name_enc ? this.crypto.decrypt(row.full_name_enc, `profile:${userId}:name`) : '', sex: row.sex, state: row.home_state, town: row.home_town, occupation: row.occupation, association: row.association,
      } : null,
      contribution: row?.ci && row.ca ? { interval: row.ci as ContributionInterval, amountKobo: Number(row.ca) } : null,
    };
  }

  // ------------------------------------------------------------------ consultation (the physician's assignment to a member)
  async startConsultation(p: Principal, intakeId: string) {
    await this.licences.assertOk(p.userId, 'physician');
    return this.db.tx(async (c) => {
      const row = (await c.query<{ member_user_id: string; red_flag: boolean; rules_version: string | null; commencement_date: string | null; paid_through: string | null; reinstated_on: string | null }>(
        `SELECT member_user_id, red_flag, rules_version, to_char(commencement_date,'YYYY-MM-DD') AS commencement_date, to_char(paid_through,'YYYY-MM-DD') AS paid_through,
                to_char(reinstated_on,'YYYY-MM-DD') AS reinstated_on FROM cover_inputs_for_intake($1)`, [intakeId])).rows[0];
      if (!row) throw new NotFoundException();
      if (!row.rules_version) throw new ConflictException({ message: 'member has no cover', reason: 'POLICY_NOT_STARTED' });
      // Cover is decided by the rules engine, never re-implemented here. A red-flag intake is treated as an emergency.
      const d = evaluateBenefit(rulesForVersion(row.rules_version),
        { commencementDate: row.commencement_date!, paidThrough: row.paid_through!, reinstatedOn: row.reinstated_on ?? undefined },
        lagosToday(), { category: 'general_illness', urgency: row.red_flag ? 'emergency' : 'non_emergency' });
      if (!d.allowed) throw new ConflictException({ message: 'member is not covered for this consultation', reason: d.reason, availableFrom: d.availableFrom ?? null });
      try {
        const r = await c.query<{ id: string }>(`INSERT INTO consultations(intake_id, member_user_id, physician_user_id, dependant_id) VALUES ($1,$2,$3, intake_dependant($1)) RETURNING id`, [intakeId, row.member_user_id, p.userId]);
        await this.audit.record({ actorUserId: p.userId, actorRole: 'physician', action: 'consultation.started', resourceType: 'consultation', resourceId: r.rows[0].id, outcome: 'success', retentionClass: 'clinical_access', metadata: { emergency: row.red_flag } }, c);
        return { id: r.rows[0].id, channel: 'not_live_placeholder' };
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw new ConflictException('a consultation is already in progress for this intake');
        throw e;
      }
    }, { userId: p.userId });
  }

  async completeConsultation(p: Principal, id: string) {
    return this.db.tx(async (c) => {
      const r = await c.query(`UPDATE consultations SET status='completed', ended_at=now(),
              session_state = CASE WHEN session_state IN ('created','live') THEN 'ended' ELSE session_state END WHERE id=$1 AND status='in_progress' AND physician_user_id=$2 RETURNING id`, [id, p.userId]);
      if (!r.rowCount) throw new NotFoundException();
      await this.audit.record({ actorUserId: p.userId, actorRole: 'physician', action: 'consultation.completed', resourceType: 'consultation', resourceId: id, outcome: 'success', retentionClass: 'clinical_access' }, c);
      return { id, status: 'completed' };
    }, { userId: p.userId });
  }

  /** Tell the pharmacy about a new order, or operations about one that could not be placed. Same transaction as the routing. */
  private async afterRoute(c: PoolClient, rxId: string, route: { status: string; pharmacyId: string | null }) {
    if (route.status === 'routed' && route.pharmacyId) await enqueueNotify(c, 'rx_new_order', { kind: 'pharmacy_staff', id: route.pharmacyId }, `rx:${rxId}:routed:${route.pharmacyId}`);
    else if (route.status === 'unrouted') await enqueueNotify(c, 'order_unrouted', { kind: 'roles', roles: ['operations_manager'] }, `rx:${rxId}:unrouted:${Date.now()}`);
  }

  // ------------------------------------------------------------------ issue
  private async context(c: PoolClient, memberId: string) {
    const r = (await c.query<{ dob: string | null; address_enc: Buffer | null; preferred: string | null }>(
      `SELECT to_char(date_of_birth,'YYYY-MM-DD') AS dob, address_enc, preferred_pharmacy_id AS preferred FROM routing_context($1)`, [memberId])).rows[0];
    if (!r) throw new ForbiddenException();
    const address = r.address_enc ? (JSON.parse(this.crypto.decrypt(r.address_enc, `profile:${memberId}`)) as Address) : null;
    return { dob: r.dob, address, preferred: r.preferred };
  }

  private async routeInTx(c: PoolClient, rxId: string, address: Address, controlled: boolean, preferred: string | null, excludeIds: string[]) {
    const { result, info } = await this.network.choose(c, address, { needsControlled: controlled, preferredId: preferred, excludeIds });
    if (!result.chosen) return { status: 'unrouted' as const, pharmacyId: null, reason: 'no eligible pharmacy', name: null };
    return { status: 'routed' as const, pharmacyId: result.chosen.id, reason: result.chosen.reason, name: info.get(result.chosen.id)?.name ?? null };
  }

  async issue(p: Principal, consultationId: string, b: { items: Item[]; drugClass: string; daysSupply: number; refills: number; delivery: boolean }) {
    await this.licences.assertOk(p.userId, 'physician');
    const policy = await this.policies.active();                       // read outside the transaction
    return this.db.tx(async (c) => {
      const con = (await c.query<{ member_user_id: string }>(`SELECT member_user_id FROM consultations WHERE id=$1 AND status='in_progress' AND physician_user_id=$2`, [consultationId, p.userId])).rows[0];
      if (!con) throw new NotFoundException('no open consultation');
      const ctx = await this.context(c, con.member_user_id);
      const today = lagosToday();
      // An unknown date of birth counts as age 0, so any age-restricted class is refused (fail closed).
      const decision: DispensingDecision = evaluatePrescription(policy, {
        drugClass: b.drugClass, prescriberRole: 'physician', daysSupply: b.daysSupply, refills: b.refills, delivery: b.delivery, patientAgeYears: ctx.dob ? ageOn(ctx.dob, today) : 0,
      });
      const id = randomUUID();
      if (!decision.allowed) {
        // Recorded on its own connection: this transaction is about to roll back, and a refusal must still be on the record.
        await this.audit.record({ actorUserId: p.userId, actorRole: 'physician', action: 'prescription.refused', resourceType: 'consultation', resourceId: consultationId, outcome: 'denied', retentionClass: 'clinical_access', metadata: { drugClass: b.drugClass, reasons: decision.reasons, policyVersion: decision.policyVersion } });
        throw new HttpException({ message: 'prescription refused by dispensing policy', reasons: decision.reasons, policyVersion: decision.policyVersion }, 422);
      }
      // The patient is asked for their address AFTER the prescription exists. Until then it waits, and is routed the moment they add it.
      const needsSecond = decision.requirements.secondApproval;
      const route = needsSecond ? { status: 'awaiting_second_approval' as const, pharmacyId: null, reason: 'awaiting second approval', name: null }
        : !ctx.address ? { status: 'awaiting_address' as const, pharmacyId: null, reason: 'waiting for the patient to add an address', name: null }
        : await this.routeInTx(c, id, ctx.address, decision.controlled, ctx.preferred, []);
      await c.query(
        `INSERT INTO prescriptions(id, consultation_id, member_user_id, physician_user_id, items_enc, drug_class, controlled, days_supply, refills, delivery,
                                   policy_version, policy_status, requirements, delivery_enc, status, pharmacy_id, route_reason, expires_at, dependant_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17, now() + make_interval(days => $18), (SELECT dependant_id FROM consultations WHERE id=$2))`,
        [id, consultationId, con.member_user_id, p.userId, this.crypto.encrypt(JSON.stringify(b.items), `rx:${id}:items`), b.drugClass, decision.controlled, b.daysSupply, b.refills, b.delivery,
          decision.policyVersion, decision.policyStatus, JSON.stringify(decision.requirements), ctx.address ? this.crypto.encrypt(JSON.stringify(ctx.address), `rx:${id}:dropoff`) : null,
          route.status, route.pharmacyId, route.reason, decision.requirements.validityDays]);
      if (route.status === 'awaiting_address') await enqueueNotify(c, 'rx_needs_address', { kind: 'rx_member', id }, `rx:${id}:needs_address`);
      else await this.afterRoute(c, id, route);
      await this.clinicalAudit(c, p, 'physician', 'prescription.issued', id, { drugClass: b.drugClass, controlled: decision.controlled, policyVersion: decision.policyVersion, status: route.status, pharmacyId: route.pharmacyId });
      return { id, status: route.status, pharmacy: route.name, controlled: decision.controlled, requirements: decision.requirements, policyVersion: decision.policyVersion, policyStatus: decision.policyStatus };
    }, { userId: p.userId });
  }

  /** Controlled tier 2 (placeholder) needs a second clinician. Only the medical director, never the prescriber. */
  async secondApprove(p: Principal, id: string) {
    if (p.activeRole !== 'medical_director' || missingFactors('medical_director' as Role, p.assurance).length) throw new ForbiddenException('second approval requires an authenticated Medical Director');
    return this.db.tx(async (c) => {
      const rx = (await c.query<{ member_user_id: string; physician_user_id: string; controlled: boolean }>(
        `SELECT member_user_id, physician_user_id, controlled FROM prescriptions WHERE id=$1 AND status='awaiting_second_approval' FOR UPDATE`, [id])).rows[0];
      if (!rx) throw new NotFoundException();
      if (rx.physician_user_id === p.userId) throw new ForbiddenException('the prescriber cannot give the second approval');
      const ctx = await this.context(c, rx.member_user_id);
      const route = ctx.address ? await this.routeInTx(c, id, ctx.address, rx.controlled, ctx.preferred, [])
        : { status: 'awaiting_address' as const, pharmacyId: null, reason: 'waiting for the patient to add an address', name: null };
      await c.query(`UPDATE prescriptions SET status=$2, pharmacy_id=$3, route_reason=$4, second_approved_by=$5 WHERE id=$1`, [id, route.status, route.pharmacyId, route.reason, p.userId]);
      if (ctx.address) await this.afterRoute(c, id, route);
      else await enqueueNotify(c, 'rx_needs_address', { kind: 'rx_member', id }, `rx:${id}:needs_address`);
      await this.clinicalAudit(c, p, 'medical_director', 'prescription.second_approved', id, { status: route.status });
      return { id, status: route.status, pharmacy: route.name };
    }, { userId: p.userId });
  }

  async reroute(p: Principal, id: string) {
    return this.db.tx(async (c) => {
      const rx = (await c.query<{ member_user_id: string; controlled: boolean; declined: string[] }>(
        `SELECT member_user_id, controlled, declined_pharmacy_ids AS declined FROM prescriptions WHERE id=$1 AND physician_user_id=$2 AND status='unrouted' FOR UPDATE`, [id, p.userId])).rows[0];
      if (!rx) throw new NotFoundException();
      const ctx = await this.context(c, rx.member_user_id);
      const route = await this.routeInTx(c, id, ctx.address!, rx.controlled, ctx.preferred, rx.declined);
      await c.query(`UPDATE prescriptions SET status=$2, pharmacy_id=$3, route_reason=$4 WHERE id=$1`, [id, route.status, route.pharmacyId, route.reason]);
      await this.afterRoute(c, id, route);
      await this.clinicalAudit(c, p, 'physician', 'prescription.rerouted', id, { status: route.status });
      return { id, status: route.status, pharmacy: route.name };
    }, { userId: p.userId });
  }

  async cancel(p: Principal, id: string) {
    return this.db.tx(async (c) => {
      const r = await c.query(`UPDATE prescriptions SET status='cancelled' WHERE id=$1 AND physician_user_id=$2 AND status IN ('awaiting_address','awaiting_second_approval','unrouted','routed') RETURNING id`, [id, p.userId]);
      if (!r.rowCount) throw new ConflictException('prescription not found or can no longer be cancelled');
      await this.clinicalAudit(c, p, 'physician', 'prescription.cancelled', id);
      return { id, status: 'cancelled' };
    }, { userId: p.userId });
  }

  // ------------------------------------------------------------------ reads
  async forMember(userId: string) {
    return this.db.tx(async (c) => {
      const rows = (await c.query(
        `SELECT r.id, r.status, r.items_enc, r.delivery, r.controlled, to_char(r.expires_at,'YYYY-MM-DD') AS "expiresOn", r.issued_at AS "issuedAt",
                p.name AS "pharmacyName", p.address_text AS "pharmacyAddress",
                d.id AS "deliveryId", d.status AS "deliveryStatus", d.tracking_url AS "trackingUrl", d.code_enc,
                to_char(r.issued_at,'YYYY-MM-DD') AS "issuedOn"
         FROM prescriptions r LEFT JOIN pharmacies p ON p.id = r.pharmacy_id LEFT JOIN deliveries d ON d.prescription_id = r.id
         ORDER BY r.issued_at DESC LIMIT 50`)).rows;
      return rows.map((r) => ({
        id: r.id, status: r.status, delivery: r.delivery, controlled: r.controlled, issuedOn: r.issuedOn, expiresOn: r.expiresOn,
        items: JSON.parse(this.crypto.decrypt(r.items_enc, `rx:${r.id}:items`)) as Item[],
        pharmacy: r.pharmacyName ? { name: r.pharmacyName, addressText: r.pharmacyAddress } : null,
        deliveryInfo: r.deliveryId ? {
          id: r.deliveryId, status: r.deliveryStatus, trackingUrl: r.trackingUrl,
          // The patient reads this code to the rider. It is shown only while the delivery is still open.
          handoverCode: ['pending_courier', 'courier_assigned', 'picked_up'].includes(r.deliveryStatus) ? this.crypto.decrypt(r.code_enc, `delivery:${r.deliveryId}:code`) : null,
        } : null,
      }));
    }, { userId });
  }

  /** The physician's own open consultations, with what is needed to run the visit. No patient identity. */
  async openConsultations(userId: string) {
    return this.db.tx(async (c) => {
      const rows = (await c.query<{ id: string; intakeId: string; channel: string; sessionState: string; startedAt: string }>(
        `SELECT id, intake_id AS "intakeId", channel, session_state AS "sessionState", started_at AS "startedAt"
         FROM consultations WHERE physician_user_id=$1 AND status='in_progress' ORDER BY started_at DESC LIMIT 50`, [userId])).rows;
      // Who is the patient? Mostly the member; for a dependant, show their name, relationship and age.
      const out = [];
      for (const r of rows) {
        const d = (await c.query<{ dependant_id: string; full_name_enc: Buffer; born_on_enc: Buffer; relationship: string }>('SELECT * FROM patient_of_intake($1)', [r.intakeId])).rows[0];
        const patient = d ? { forDependant: true, name: this.crypto.decrypt(d.full_name_enc, `dependant:${d.dependant_id}:name`), relationship: d.relationship,
          ageYears: Math.floor((Date.now() - Date.parse(this.crypto.decrypt(d.born_on_enc, `dependant:${d.dependant_id}:born`))) / 31_557_600_000) } : { forDependant: false };
        out.push({ ...r, patient });
      }
      return out;
    }, { userId });
  }

  /** Orders waiting for a second approver. Reading the medicines is a clinical access and is audited. */
  async awaitingApproval(p: Principal) {
    if (p.activeRole !== 'medical_director' || missingFactors('medical_director' as Role, p.assurance).length) throw new ForbiddenException('second approval requires an authenticated Medical Director');
    return this.db.tx(async (c) => {
      const rows = (await c.query(
        `SELECT id, items_enc, drug_class AS "drugClass", days_supply AS "daysSupply", refills, delivery, issued_at AS "issuedAt"
         FROM prescriptions WHERE status='awaiting_second_approval' AND physician_user_id <> $1 ORDER BY issued_at LIMIT 50`, [p.userId])).rows;
      for (const r of rows) await this.clinicalAudit(c, p, 'medical_director', 'prescription.read', r.id);
      return rows.map(({ items_enc, ...r }) => ({ ...r, items: JSON.parse(this.crypto.decrypt(items_enc, `rx:${r.id}:items`)) as Item[] }));
    }, { userId: p.userId });
  }

  async forPhysician(userId: string) {
    return this.db.tx((c) => c.query(
      `SELECT r.id, r.status, r.drug_class AS "drugClass", r.controlled, r.issued_at AS "issuedAt", p.name AS "pharmacy"
       FROM prescriptions r LEFT JOIN pharmacies p ON p.id = r.pharmacy_id ORDER BY r.issued_at DESC LIMIT 100`).then((r) => r.rows), { userId });
  }

  private pharmacyOf(p: Principal): string {
    const org = p.organisations.pharmacy;
    if (!org) throw new ForbiddenException('your account is not linked to a pharmacy');
    return org;
  }

  /** The pharmacy sees what it must dispense and the conditions, never the patient's identity, address or phone. */
  async pharmacyQueue(p: Principal) {
    const pharmacyId = this.pharmacyOf(p);
    return this.db.tx(async (c) => {
      const rows = (await c.query(
        `SELECT id, status, items_enc, drug_class AS "drugClass", controlled, days_supply AS "daysSupply", refills, delivery, requirements,
                to_char(expires_at,'YYYY-MM-DD') AS "expiresOn", issued_at AS "issuedAt"
         FROM prescriptions WHERE pharmacy_id=$1 AND status IN ('routed','verified','dispensed') ORDER BY issued_at LIMIT 100`, [pharmacyId])).rows;
      for (const r of rows) await this.clinicalAudit(c, p, 'pharmacy', 'prescription.read', r.id);
      return rows.map(({ items_enc, ...r }) => ({ ...r, items: JSON.parse(this.crypto.decrypt(items_enc, `rx:${r.id}:items`)) as Item[] }));
    }, { userId: p.userId });
  }

  private async lockOwn(c: PoolClient, pharmacyId: string, id: string, statuses: string[]) {
    const rx = (await c.query<{ status: string; controlled: boolean; delivery: boolean; member_user_id: string; requirements: DispensingDecision['requirements']; expired: boolean; delivery_enc: Buffer | null }>(
      `SELECT status, controlled, delivery, member_user_id, requirements, expires_at < now() AS expired, delivery_enc FROM prescriptions WHERE id=$1 AND pharmacy_id=$2 FOR UPDATE`, [id, pharmacyId])).rows[0];
    if (!rx) throw new NotFoundException();
    if (!statuses.includes(rx.status)) throw new ConflictException(`prescription is ${rx.status}`);
    // An expired order is refused. (Marking it 'expired' needs a sweep outside this transaction: finding F-72.)
    if (rx.expired) throw new ConflictException('prescription has expired');
    return rx;
  }

  async verify(p: Principal, id: string) {
    const pharmacyId = this.pharmacyOf(p);
    return this.db.tx(async (c) => {
      await this.lockOwn(c, pharmacyId, id, ['routed']);
      await c.query(`UPDATE prescriptions SET status='verified', verified_by=$2, verified_at=now() WHERE id=$1`, [id, p.userId]);
      await this.clinicalAudit(c, p, 'pharmacy', 'prescription.verified', id, { pharmacyId });
      return { id, status: 'verified' };
    }, { userId: p.userId });
  }

  /** Decline: the order moves to the next pharmacy; this one is never offered it again. */
  async decline(p: Principal, id: string, reason: string) {
    const pharmacyId = this.pharmacyOf(p);
    return this.db.tx(async (c) => {
      const rx = await this.lockOwn(c, pharmacyId, id, ['routed']);
      const declined = (await c.query<{ d: string[] }>('SELECT declined_pharmacy_ids AS d FROM prescriptions WHERE id=$1', [id])).rows[0].d.concat(pharmacyId);
      const ctx = JSON.parse(this.crypto.decrypt(rx.delivery_enc!, `rx:${id}:dropoff`)) as Address;
      // Preference is irrelevant once the preferred (or nearest) pharmacy has declined, so route purely by distance.
      const route = await this.routeInTx(c, id, ctx, rx.controlled, null, declined);
      const moved = (await c.query<{ ok: boolean }>('SELECT decline_prescription($1,$2,$3,$4,$5) AS ok', [id, route.status, route.pharmacyId, route.reason, declined])).rows[0].ok;
      if (!moved) throw new ConflictException('order is no longer with this pharmacy');
      await this.afterRoute(c, id, route);
      await this.clinicalAudit(c, p, 'pharmacy', 'prescription.declined', id, { pharmacyId, reason, nowStatus: route.status });
      return { id, status: route.status };
    }, { userId: p.userId });
  }

  async dispense(p: Principal, id: string) {
    const pharmacyId = this.pharmacyOf(p);
    return this.db.tx(async (c) => {
      const rx = await this.lockOwn(c, pharmacyId, id, ['verified']);
      if (rx.requirements.pharmacistVerification === false) throw new ConflictException('policy error');   // defensive; the policy validator forbids this
      if (rx.requirements.pharmacyAuthorisationRequired) {
        const ok = (await c.query(`SELECT 1 FROM pharmacies WHERE id=$1 AND controlled_authorised_until >= $2::date AND licence_expires_on >= $2::date`, [pharmacyId, lagosToday()])).rowCount;
        if (!ok) throw new ConflictException('this pharmacy has no current authorisation to dispense this class of medicine');
      }
      await c.query(`UPDATE prescriptions SET status='dispensed', dispensed_by=$2, dispensed_at=now() WHERE id=$1`, [id, p.userId]);
      let deliveryId: string | null = null;
      if (rx.delivery) {
        deliveryId = randomUUID();
        const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
        const dropoff = this.crypto.encrypt(this.crypto.decrypt(rx.delivery_enc!, `rx:${id}:dropoff`), `delivery:${deliveryId}:dropoff`);   // re-bound to the delivery row
        await c.query(
          `INSERT INTO deliveries(id, prescription_id, member_user_id, pharmacy_id, dropoff_enc, code_hash, code_enc, requirements) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
          [deliveryId, id, rx.member_user_id, pharmacyId, dropoff, codeHash(this.env.OTP_HMAC_KEY, code), this.crypto.encrypt(code, `delivery:${deliveryId}:code`), JSON.stringify(rx.requirements)]);
        await c.query(`INSERT INTO delivery_events(delivery_id, status, source) VALUES ($1,'pending_courier','pharmacy')`, [deliveryId]);
        await c.query(`INSERT INTO outbox_events(topic, payload) VALUES ('logistics.delivery_requested', $1::jsonb)`, [JSON.stringify({ deliveryId })]);   // ids only
      }
      await enqueueNotify(c, rx.delivery ? 'rx_ready_delivery' : 'rx_ready_collection', { kind: 'rx_member', id }, `rx:${id}:dispensed`);
      await this.clinicalAudit(c, p, 'pharmacy', 'prescription.dispensed', id, { pharmacyId, deliveryId });
      return { id, status: 'dispensed', deliveryId, collection: !rx.delivery };
    }, { userId: p.userId });
  }

  async collect(p: Principal, id: string, idChecked: boolean) {
    const pharmacyId = this.pharmacyOf(p);
    return this.db.tx(async (c) => {
      const rx = await this.lockOwn(c, pharmacyId, id, ['dispensed']);
      if (rx.delivery) throw new ConflictException('this order is for delivery, not collection');
      if (rx.requirements.idCheckAtHandover && !idChecked) throw new BadRequestException('the patient\'s identity must be checked before handing over this medicine');
      await c.query(`UPDATE prescriptions SET status='collected' WHERE id=$1`, [id]);
      await this.clinicalAudit(c, p, 'pharmacy', 'prescription.collected', id, { idChecked });
      return { id, status: 'collected' };
    }, { userId: p.userId });
  }

  // ------------------------------------------------------------------ courier dispatch (called by the outbox worker; no tx open during the call)
  async dispatch(deliveryId: string): Promise<void> {
    const row = (await this.db.query<{ prescription_id: string; status: string; pharmacy_name: string; pharmacy_address: string; pharmacy_lat: number; pharmacy_lon: number; dropoff_enc: Buffer; requirements: { idCheckAtHandover: boolean; signatureRequired: boolean; recipientMustBePatient: boolean } }>(
      'SELECT * FROM worker_delivery_job($1)', [deliveryId]))[0];
    if (!row) throw new Error('delivery not found');
    if (row.status !== 'pending_courier') return;                      // already handled: at-least-once delivery is safe
    const dropoff = JSON.parse(this.crypto.decrypt(row.dropoff_enc, `delivery:${deliveryId}:dropoff`)) as Address;
    const job = await this.courier.createJob({
      reference: deliveryId,
      pickup: { name: row.pharmacy_name, addressText: row.pharmacy_address, lat: row.pharmacy_lat, lon: row.pharmacy_lon },
      dropoff,
      handover: { codeRequired: true, idCheck: row.requirements.idCheckAtHandover, signature: row.requirements.signatureRequired, recipientMustBePatient: row.requirements.recipientMustBePatient },
    });
    const assigned = (await this.db.query<{ ok: boolean }>('SELECT worker_delivery_assign($1,$2,$3,$4) AS ok', [deliveryId, this.courier.name, job.courierRef, job.trackingUrl]))[0]?.ok;
    await this.audit.record({ action: 'delivery.job_created', outcome: 'success', resourceType: 'delivery', resourceId: deliveryId, metadata: { provider: this.courier.name, newlyAssigned: assigned } });
  }

  // ------------------------------------------------------------------ courier webhook
  async handleCourierWebhook(raw: Buffer | undefined, signature: string | undefined): Promise<{ status: number; outcome: string }> {
    if (!raw || !this.courier.verifySignature(raw, signature)) {
      await this.audit.record({ action: 'delivery.webhook', outcome: 'denied', metadata: { reason: 'bad_signature' } });
      return { status: 401, outcome: 'bad_signature' };
    }
    const ev = this.courier.parseEvent(raw);
    if (!ev) return { status: 400, outcome: 'malformed' };
    const r = await this.db.tx(async (c) => {
      const q = await c.query<{ outcome: Outcome; delivery_id: string | null }>(
        `SELECT outcome, delivery_id FROM delivery_apply_event($1,$2,$3,$4,$5,$6,$7,$8)`,
        [this.courier.name, ev.eventKey, ev.courierRef, ev.status, ev.handoverCode ? codeHash(this.env.OTP_HMAC_KEY, ev.handoverCode) : null, ev.idChecked, ev.signed, ev.payloadSha256]);
      const row = q.rows[0];
      if (row.delivery_id && row.outcome === 'delivered') await enqueueNotify(c, 'rx_delivered', { kind: 'delivery_member', id: row.delivery_id }, `delivery:${row.delivery_id}:delivered`);
      if (row.delivery_id && row.outcome === 'failed') {
        await enqueueNotify(c, 'delivery_problem_member', { kind: 'delivery_member', id: row.delivery_id }, `delivery:${row.delivery_id}:failed`);
        await enqueueNotify(c, 'delivery_failed_ops', { kind: 'roles', roles: ['operations_manager'] }, `delivery:${row.delivery_id}:failed`);
      }
      const bad = ['code_mismatch', 'proof_incomplete', 'locked', 'invalid_transition', 'unknown_reference'].includes(row.outcome);
      await this.audit.record({ action: `delivery.${row.outcome}`, outcome: bad ? 'error' : 'success', resourceType: 'delivery', resourceId: row.delivery_id ?? ev.courierRef, metadata: { status: ev.status } }, c);
      return row.outcome;
    });
    return { status: 200, outcome: r };
  }

  // ------------------------------------------------------------------ operations view (no personal data)
  /** Operations: try a failed delivery again (placeholder limit of 3 failures), or turn it into a pick-up (never for controlled medicines). */
  async recoverDelivery(p: Principal, id: string, action: 'retry' | 'collection') {
    return this.db.tx(async (c) => {
      const fn = action === 'retry' ? 'delivery_retry' : 'delivery_to_collection';
      const res = (await c.query<{ r: string }>(`SELECT ${fn}($1) AS r`, [id])).rows[0].r;
      if (res === 'collection') {
        const rxId = (await c.query<{ prescription_id: string }>('SELECT prescription_id FROM deliveries WHERE id=$1', [id])).rows[0].prescription_id;
        await enqueueNotify(c, 'rx_ready_collection', { kind: 'rx_member', id: rxId }, `rx:${rxId}:to-collection:${id}`);
      }
      await this.audit.record({ actorUserId: p.userId, actorRole: p.activeRole, action: `delivery.${action}`, resourceType: 'delivery', resourceId: id, outcome: ['retried', 'collection'].includes(res) ? 'success' : 'denied', metadata: { result: res } }, c);
      return res;
    }, { userId: p.userId });
  }

  // ------------------------------------------------------------------ medicine that comes back (placeholder rules: F-89, F-92)
  /** Orders that may be taken back (failed delivery, or not collected after the hold period) plus what has already been recorded. No patient details. */
  async returnsList(p: Principal) {
    const pharmacyId = this.pharmacyOf(p);
    return this.db.tx(async (c) => {
      const eligible = (await c.query(
        `SELECT r.id, r.controlled, r.delivery, r.drug_class AS "drugClass", r.dispensed_at AS "dispensedAt",
                CASE WHEN r.delivery THEN 'delivery_failed' ELSE 'not_collected' END AS reason
         FROM prescriptions r LEFT JOIN deliveries d ON d.prescription_id = r.id
         WHERE r.pharmacy_id=$1 AND NOT EXISTS (SELECT 1 FROM returned_medicine m WHERE m.prescription_id = r.id)
           AND ((r.delivery AND d.status = 'failed') OR (NOT r.delivery AND r.status = 'dispensed' AND r.dispensed_at <= now() - interval '${RETURN_HOLD_DAYS} days'))
         ORDER BY r.issued_at LIMIT 100`, [pharmacyId])).rows;
      const recorded = (await c.query(
        `SELECT prescription_id AS id, controlled, reason, state, note, received_at AS "receivedAt", resolved_at AS "resolvedAt"
         FROM returned_medicine WHERE pharmacy_id=$1 ORDER BY received_at DESC LIMIT 100`, [pharmacyId])).rows;
      return { holdDays: RETURN_HOLD_DAYS, eligible, recorded };
    }, { userId: p.userId });
  }

  async returnReceive(p: Principal, rxId: string) {
    this.pharmacyOf(p);
    return this.db.tx(async (c) => {
      const res = (await c.query<{ r: string }>('SELECT return_receive($1) AS r', [rxId])).rows[0].r;
      await this.clinicalAudit(c, p, 'pharmacy', 'medicine.return_received', rxId, { result: res }, res === 'quarantined' ? 'success' : 'denied');
      return res;
    }, { userId: p.userId });
  }

  async returnResolve(p: Principal, rxId: string, state: 'returned_to_supplier' | 'destroyed', note: string) {
    this.pharmacyOf(p);
    return this.db.tx(async (c) => {
      const res = (await c.query<{ r: string }>('SELECT return_resolve($1,$2,$3) AS r', [rxId, state, note])).rows[0].r;
      await this.clinicalAudit(c, p, 'pharmacy', 'medicine.return_resolved', rxId, { result: res }, res === state ? 'success' : 'denied');   // the note itself stays out of the audit trail
      return res;
    }, { userId: p.userId });
  }

  async operationsList(userId: string) {
    return this.db.tx((c) => c.query(
      `SELECT d.id, d.status, d.failure_count AS "failureCount", d.courier_provider AS "courier", p.name AS "pharmacy", d.created_at AS "createdAt", d.updated_at AS "updatedAt"
       FROM deliveries d JOIN pharmacies p ON p.id = d.pharmacy_id ORDER BY d.updated_at DESC LIMIT 200`).then((r) => r.rows), { userId });
  }

  /** Dev only (mock courier): the member plays the rider using their own handover code. Goes through the signed webhook path. */
  async mockCourierStep(userId: string, deliveryId: string, step: 'picked_up' | 'delivered' | 'failed', opts: { wrongCode?: boolean } = {}) {
    const m = this.courier as unknown as { sign?: (b: Buffer) => string };
    if (this.courier.name !== 'mock-courier' || this.env.NODE_ENV === 'production' || !m.sign) throw new NotFoundException();
    const d = (await this.db.tx((c) => c.query<{ courier_ref: string | null; code_enc: Buffer; requirements: { idCheckAtHandover: boolean; signatureRequired: boolean } }>(
      'SELECT courier_ref, code_enc, requirements FROM deliveries WHERE id=$1', [deliveryId]), { userId })).rows[0];
    if (!d || !d.courier_ref) throw new NotFoundException();
    const code = this.crypto.decrypt(d.code_enc, `delivery:${deliveryId}:code`);
    const body = Buffer.from(JSON.stringify({
      id: `mock-${deliveryId}-${step}-${Date.now()}`, reference: d.courier_ref, status: step,
      proof: step === 'delivered' ? { code: opts.wrongCode ? '000000' : code, idChecked: d.requirements.idCheckAtHandover, signed: d.requirements.signatureRequired } : undefined,
    }));
    return this.handleCourierWebhook(body, m.sign(body));
  }
}
