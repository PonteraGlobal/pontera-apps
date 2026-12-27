import { BadRequestException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { RuleSet, evaluateCover } from '@pontera/shared';
import { CRYPTO, DB, ENV } from '../common/tokens';
import { Db } from '../db/db.service';
import { Env } from '../config/env';
import { FieldCrypto, hmacHex } from '../common/crypto';
import { AuditService } from '../audit/audit.service';
import { Principal } from '../auth/session.service';
import { normalizeNgPhone } from '../auth/phone';
import { lagosToday, rulesForVersion } from '../members/members.controller';
import { CONSENT_WORDING_VERSION, LIMITS, ConsentPurpose, isPurpose } from './consent';

export const RELATIONSHIPS = ['spouse', 'child', 'parent', 'sibling', 'other'] as const;
const Name = z.string().trim().min(2).max(100);
const Born = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const DependantInput = z.object({ fullName: Name, bornOn: Born, relationship: z.enum(RELATIONSHIPS) });

const EvidenceType = z.enum(['nin_slip', 'voters_card', 'drivers_licence', 'intl_passport', 'community_attestation', 'none']);
export const EnrolItem = z.object({
  clientRef: z.string().min(8).max(80),
  phone: z.string().max(30),
  fullName: Name,
  language: z.enum(['en', 'yo', 'ha', 'ig', 'pcm']).default('en'),
  consent: z.object({
    method: z.enum(['agent_signature', 'agent_voice']), proofRef: z.string().trim().min(1).max(200),
    wordingVersion: z.string().max(60), purposes: z.array(z.string()).min(1).max(10),
  }),
  identity: z.object({ type: EvidenceType, reference: z.string().trim().max(100).optional() }),
  dependants: z.array(DependantInput).max(LIMITS.maxDependants).default([]),
});
export type EnrolItemT = z.infer<typeof EnrolItem>;

export type ItemStatus = 'accepted' | 'duplicate_ignored' | 'conflict' | 'rejected';

const perHour = new Map<string, number[]>();
/** Probing for who already has an account is the one thing a capture screen could be abused for, so agents are rate limited. */
function allowItems(id: string, n: number): boolean {
  const now = Date.now(); const a = (perHour.get(id) ?? []).filter((t) => now - t < 3_600_000);
  if (a.length + n > LIMITS.maxAgentItemsPerHour) return false;
  for (let i = 0; i < n; i++) a.push(now);
  perHour.set(id, a); return true;
}

const yearsBetween = (born: string, today: string): number => {
  let y = Number(today.slice(0, 4)) - Number(born.slice(0, 4));
  if (today.slice(5) < born.slice(5)) y--;
  return y;
};
const validDate = (s: string) => { const d = new Date(`${s}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; };

export const maskName = (n: string | null) => { if (!n) return 'Name not given'; const p = n.trim().split(/\s+/); return p.length > 1 ? `${p[0]} ${p[p.length - 1][0]}.` : p[0]; };
export const maskPhone = (p: string) => `•••• ${p.slice(-4)}`;

@Injectable()
export class EnrolmentService {
  constructor(
    @Inject(DB) private readonly db: Db, @Inject(ENV) private readonly env: Env, @Inject(CRYPTO) private readonly crypto: FieldCrypto,
    private readonly audit: AuditService,
  ) {}

  blindIndex(phone: string) { return hmacHex(this.env.BLIND_INDEX_KEY, phone); }
  encryptPhone(phone: string) { return this.crypto.encrypt(phone, 'users.phone'); }
  decryptPhone(b: Buffer) { return this.crypto.decrypt(b, 'users.phone'); }
  private nameOf(b: Buffer | null) { try { return b ? this.crypto.decrypt(b, 'users.display_name') : null; } catch { return null; } }

  /** Validates a date of birth and returns it, or throws a plain-language error. */
  checkBorn(born: string): string {
    const today = lagosToday();
    if (!validDate(born) || born > today || yearsBetween(born, today) > 120) throw new BadRequestException('date of birth is not valid');
    return born;
  }

  // ---------------------------------------------------------------- dependants
  async listDependants(p: Principal) {
    const today = lagosToday();
    const rows = await this.db.tx((c) => c.query<{ id: string; full_name_enc: Buffer; born_on_enc: Buffer; relationship: string; added_via: string; created_at: string }>(
      `SELECT id, full_name_enc, born_on_enc, relationship, added_via, created_at FROM dependants WHERE guardian_user_id=$1 AND status='active' ORDER BY created_at`, [p.userId]), { userId: p.userId });
    return rows.rows.map((r) => {
      const born = this.crypto.decrypt(r.born_on_enc, `dependant:${r.id}:born`); const age = yearsBetween(born, today);
      return { id: r.id, fullName: this.crypto.decrypt(r.full_name_enc, `dependant:${r.id}:name`), relationship: r.relationship, ageYears: age, addedVia: r.added_via,
        // reaching adulthood needs the person's own consent (SDS 12.2); the flag is what the screen acts on
        needsOwnConsent: age >= LIMITS.ageOfMajority };
    });
  }

  async addDependant(p: Principal, input: z.infer<typeof DependantInput>) {
    const born = this.checkBorn(input.bornOn);
    return this.db.tx(async (c) => {
      const n = Number((await c.query(`SELECT count(*)::int AS n FROM dependants WHERE guardian_user_id=$1 AND status='active'`, [p.userId])).rows[0].n);
      if (n >= LIMITS.maxDependants) throw new BadRequestException(`at most ${LIMITS.maxDependants} dependants for now`);
      const id = (await c.query<{ id: string }>('SELECT gen_random_uuid() AS id')).rows[0].id;
      await c.query(`INSERT INTO dependants(id, guardian_user_id, full_name_enc, born_on_enc, relationship) VALUES ($1,$2,$3,$4,$5)`,
        [id, p.userId, this.crypto.encrypt(input.fullName, `dependant:${id}:name`), this.crypto.encrypt(born, `dependant:${id}:born`), input.relationship]);
      await c.query(`INSERT INTO consent_records(subject_user_id, dependant_id, purpose, granted, wording_version, method, captured_by) VALUES ($1,$2,'care_delivery',true,$3,'guardian',$1)`,
        [p.userId, id, CONSENT_WORDING_VERSION]);
      await this.audit.record({ actorUserId: p.userId, actorRole: p.activeRole, action: 'dependant.added', resourceType: 'dependant', resourceId: id, outcome: 'success', metadata: { relationship: input.relationship } }, c);
      return id;
    }, { userId: p.userId });
  }

  async removeDependant(p: Principal, id: string): Promise<boolean> {
    return this.db.tx(async (c) => {
      const r = await c.query(`UPDATE dependants SET status='removed', removed_at=now() WHERE id=$1 AND guardian_user_id=$2 AND status='active'`, [id, p.userId]);
      if (r.rowCount !== 1) return false;
      await c.query(`INSERT INTO consent_records(subject_user_id, dependant_id, purpose, granted, wording_version, method, captured_by) VALUES ($1,$2,'care_delivery',false,$3,'guardian',$1)`, [p.userId, id, CONSENT_WORDING_VERSION]);
      await this.audit.record({ actorUserId: p.userId, actorRole: p.activeRole, action: 'dependant.removed', resourceType: 'dependant', resourceId: id, outcome: 'success' }, c);
      return true;
    }, { userId: p.userId });
  }

  // ---------------------------------------------------------------- consent centre
  /** Refuses (403, code consent_required) unless the person's latest record for this purpose is a yes. */
  async requireConsent(userId: string, purpose: ConsentPurpose, why: string): Promise<void> {
    const r = await this.db.tx((c) => c.query<{ granted: boolean }>(
      `SELECT granted FROM consent_records WHERE subject_user_id=$1 AND purpose=$2 AND dependant_id IS NULL ORDER BY created_at DESC, id DESC LIMIT 1`, [userId, purpose]), { userId });
    if (r.rows[0]?.granted !== true) throw new ForbiddenException({ message: why, code: 'consent_required', purpose });
  }

  async consentState(p: Principal): Promise<Record<ConsentPurpose, { granted: boolean; at: string | null; method: string | null }>> {
    const rows = await this.db.tx((c) => c.query<{ purpose: string; granted: boolean; created_at: string; method: string }>(
      `SELECT DISTINCT ON (purpose) purpose, granted, created_at, method FROM consent_records WHERE subject_user_id=$1 AND dependant_id IS NULL ORDER BY purpose, created_at DESC, id DESC`, [p.userId]), { userId: p.userId });
    const by = new Map(rows.rows.map((r) => [r.purpose, r]));
    const out: Record<string, { granted: boolean; at: string | null; method: string | null }> = {};
    for (const k of ['care_delivery', 'share_with_cover_partner', 'contact_sms', 'contact_whatsapp', 'ai_processing', 'analytics', 'group_status_sharing']) {
      const r = by.get(k); out[k] = { granted: r?.granted ?? false, at: r?.created_at ?? null, method: r?.method ?? null };
    }
    return out as Record<ConsentPurpose, { granted: boolean; at: string | null; method: string | null }>;
  }

  async setConsent(p: Principal, purpose: ConsentPurpose, granted: boolean) {
    await this.db.tx(async (c) => {
      await c.query(`INSERT INTO consent_records(subject_user_id, purpose, granted, wording_version, method, captured_by) VALUES ($1,$2,$3,$4,'self',$1)`, [p.userId, purpose, granted, CONSENT_WORDING_VERSION]);
      await this.audit.record({ actorUserId: p.userId, actorRole: p.activeRole, action: granted ? 'consent.granted' : 'consent.withdrawn', resourceType: 'consent', resourceId: purpose, outcome: 'success' }, c);
    }, { userId: p.userId });
  }

  // ---------------------------------------------------------------- agents
  async apply(p: Principal, area: string) {
    const r = await this.db.tx(async (c) => {
      const s = (await c.query<{ s: string }>('SELECT agent_apply($1) AS s', [area])).rows[0].s;
      await this.audit.record({ actorUserId: p.userId, actorRole: p.activeRole, action: 'agent.applied', resourceType: 'agent', resourceId: p.userId, outcome: s === 'applied' ? 'success' : 'denied', metadata: { result: s } }, c);
      return s;
    }, { userId: p.userId });
    return r;
  }

  async myAgentStatus(p: Principal) {
    const r = await this.db.tx((c) => c.query<{ status: string; area: string; decision_note: string | null }>('SELECT status, area, decision_note FROM agent_profiles WHERE user_id=$1', [p.userId]), { userId: p.userId });
    return r.rows[0] ? { status: r.rows[0].status, area: r.rows[0].area, note: r.rows[0].decision_note } : { status: 'none' };
  }

  async applications(p: Principal, status: string) {
    const r = await this.db.tx((c) => c.query<{ user_id: string; status: string; area: string; applied_at: string; phone_enc: Buffer }>('SELECT * FROM agent_applications($1)', [status]), { userId: p.userId });
    await this.audit.record({ actorUserId: p.userId, actorRole: p.activeRole, action: 'agent.applications.read', resourceType: 'agent', outcome: 'success', metadata: { count: r.rows.length } });
    return r.rows.map((x) => ({ userId: x.user_id, status: x.status, area: x.area, appliedAt: x.applied_at, phone: maskPhone(this.decryptPhone(x.phone_enc)) }));
  }

  async decide(p: Principal, userId: string, decision: 'approve' | 'reject' | 'suspend', note: string) {
    return this.db.tx(async (c) => {
      const s = (await c.query<{ s: string }>('SELECT agent_decide($1,$2,$3) AS s', [userId, decision, note])).rows[0].s;
      await this.audit.record({ actorUserId: p.userId, actorRole: p.activeRole, action: `agent.${decision}`, resourceType: 'agent', resourceId: userId, outcome: ['active', 'rejected', 'suspended'].includes(s) ? 'success' : 'denied', metadata: { result: s } }, c);
      return s;
    }, { userId: p.userId });
  }

  /** Offline-capture sync: one result per item, so a bad record never blocks the rest and a retry is harmless. */
  async enrolBatch(p: Principal, rawItems: unknown[]) {
    if (!allowItems(p.userId, rawItems.length)) return { limited: true as const };
    const results: { clientRef: string | null; status: ItemStatus; problems?: string[] }[] = [];
    for (const raw of rawItems) {
      const ref = typeof (raw as { clientRef?: unknown })?.clientRef === 'string' ? (raw as { clientRef: string }).clientRef : null;
      const parsed = EnrolItem.safeParse(raw);
      if (!parsed.success) { results.push({ clientRef: ref, status: 'rejected', problems: parsed.error.issues.map((i) => i.path.join('.') || 'item').slice(0, 5) }); continue; }
      const problems = this.checkItem(parsed.data);
      if (problems.length) { results.push({ clientRef: ref, status: 'rejected', problems }); continue; }
      const status = await this.enrolOne(p, parsed.data);
      results.push({ clientRef: ref, status });
    }
    return { limited: false as const, results };
  }

  private checkItem(i: EnrolItemT): string[] {
    const bad: string[] = [];
    if (!normalizeNgPhone(i.phone)) bad.push('phone');
    if (i.consent.wordingVersion !== CONSENT_WORDING_VERSION) bad.push('consent.wordingVersion (out of date: show the current wording)');
    if (!i.consent.purposes.every(isPurpose)) bad.push('consent.purposes');
    if (!i.consent.purposes.includes('care_delivery')) bad.push('consent.purposes (care_delivery is needed to enrol)');
    if (i.consent.purposes.includes('group_status_sharing')) bad.push('consent.purposes (group sharing is agreed by the member when they accept a group)');
    if (i.identity.type !== 'none' && !i.identity.reference) bad.push('identity.reference');
    try { for (const d of i.dependants) this.checkBorn(d.bornOn); } catch { bad.push('dependants.bornOn'); }
    return bad;
  }

  private async enrolOne(p: Principal, i: EnrolItemT): Promise<ItemStatus> {
    const phone = normalizeNgPhone(i.phone)!;
    const out = await this.db.tx(async (c: PoolClient) => {
      // dependants are encrypted per record, so the ids are chosen here and bound into each ciphertext
      const deps = i.dependants.map((d) => { const id = randomUUID(); return { id, name: this.crypto.encrypt(d.fullName, `dependant:${id}:name`).toString('base64'), born: this.crypto.encrypt(d.bornOn, `dependant:${id}:born`).toString('base64'), relationship: d.relationship }; });
      const r = (await c.query<{ outcome: string; member_user_id: string | null }>(
        'SELECT * FROM enrol_member($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)',
        [i.clientRef, this.blindIndex(phone), this.encryptPhone(phone), this.crypto.encrypt(i.fullName, 'users.display_name'),
         i.identity.type, i.identity.reference ? this.crypto.encrypt(i.identity.reference, 'enrolment.evidence') : null,
         i.consent.purposes, i.consent.method, i.consent.proofRef, i.consent.wordingVersion, i.language, JSON.stringify(deps)])).rows[0];
      await this.audit.record({ actorUserId: p.userId, actorRole: p.activeRole, action: 'enrolment.captured', resourceType: 'enrolment', resourceId: i.clientRef, outcome: r.outcome === 'denied' ? 'denied' : 'success', metadata: { result: r.outcome, dependants: i.dependants.length } }, c);
      return r.outcome;
    }, { userId: p.userId });
    if (out === 'denied') throw new BadRequestException('this agent account is not active');
    return out as ItemStatus;
  }

  async myBatch(p: Principal) {
    const r = await this.db.tx((c) => c.query<{ enrolment_id: string; created_at: string; name_enc: Buffer | null; phone_enc: Buffer; signed_in: boolean }>('SELECT * FROM agent_batch(100)'), { userId: p.userId });
    return r.rows.map((x) => ({ id: x.enrolment_id, capturedAt: x.created_at, name: maskName(this.nameOf(x.name_enc)), phone: maskPhone(this.decryptPhone(x.phone_enc)), memberHasSignedIn: x.signed_in }));
  }

  // ---------------------------------------------------------------- groups
  async createGroup(p: Principal, name: string) {
    return this.db.tx(async (c) => {
      const id = (await c.query<{ id: string | null }>('SELECT group_create($1) AS id', [name])).rows[0].id;
      await this.audit.record({ actorUserId: p.userId, actorRole: p.activeRole, action: 'group.created', resourceType: 'group', resourceId: id ?? undefined, outcome: id ? 'success' : 'denied' }, c);
      return id;
    }, { userId: p.userId });
  }

  async myGroups(p: Principal) {
    const r = await this.db.tx((c) => c.query<{ id: string; name: string; created_at: string }>(`SELECT id, name, created_at FROM groups WHERE admin_user_id=$1 AND status='active' ORDER BY created_at`, [p.userId]), { userId: p.userId });
    return r.rows.map((g) => ({ id: g.id, name: g.name, createdAt: g.created_at }));
  }

  async invite(p: Principal, groupId: string, rawPhone: string, label: string) {
    const phone = normalizeNgPhone(rawPhone);
    if (!phone) throw new BadRequestException('invalid phone number');
    return this.db.tx(async (c) => {
      const s = (await c.query<{ s: string }>('SELECT group_invite($1,$2,$3,$4) AS s', [groupId, this.blindIndex(phone), this.encryptPhone(phone), label])).rows[0].s;
      await this.audit.record({ actorUserId: p.userId, actorRole: p.activeRole, action: 'group.invited', resourceType: 'group', resourceId: groupId, outcome: s === 'invited' ? 'success' : 'denied', metadata: { result: s } }, c);
      return s;
    }, { userId: p.userId });
  }

  async roster(p: Principal, groupId: string, rules: RuleSet = rulesForVersion('placeholder-v0')) {
    const r = await this.db.tx((c) => c.query<{ membership_id: string; label: string; status: string; invited_at: string; phone_enc: Buffer; commencement_date: string | null; paid_through: string | null }>(
      `SELECT membership_id, label, status, invited_at, phone_enc, to_char(commencement_date,'YYYY-MM-DD') AS commencement_date, to_char(paid_through,'YYYY-MM-DD') AS paid_through FROM group_roster($1)`, [groupId]), { userId: p.userId });
    const today = lagosToday();
    await this.audit.record({ actorUserId: p.userId, actorRole: p.activeRole, action: 'group.roster.read', resourceType: 'group', resourceId: groupId, outcome: 'success', metadata: { count: r.rows.length } });
    return r.rows.map((x) => ({
      id: x.membership_id, label: x.label, phone: maskPhone(this.decryptPhone(x.phone_enc)), status: x.status, invitedAt: x.invited_at,
      // payment status only: no name, no clinical data. A member with no policy yet shows as "no cover yet".
      cover: x.status !== 'active' ? null : x.paid_through && x.commencement_date ? evaluateCover(rules, { commencementDate: x.commencement_date, paidThrough: x.paid_through }, today).status : 'no_cover_yet',
    }));
  }

  async removeMember(p: Principal, membershipId: string) {
    return this.db.tx(async (c) => {
      const ok = (await c.query<{ ok: boolean }>('SELECT group_remove($1) AS ok', [membershipId])).rows[0].ok;
      await this.audit.record({ actorUserId: p.userId, actorRole: p.activeRole, action: 'group.member.removed', resourceType: 'group_member', resourceId: membershipId, outcome: ok ? 'success' : 'denied' }, c);
      return ok;
    }, { userId: p.userId });
  }

  async myInvitations(p: Principal) {
    const r = await this.db.tx((c) => c.query<{ membership_id: string; group_name: string; status: string; invited_at: string }>('SELECT * FROM my_group_invitations()'), { userId: p.userId });
    return r.rows.map((x) => ({ id: x.membership_id, groupName: x.group_name, status: x.status, invitedAt: x.invited_at }));
  }

  async respond(p: Principal, membershipId: string, accept: boolean) {
    return this.db.tx(async (c) => {
      const s = (await c.query<{ s: string }>('SELECT group_respond($1,$2,$3) AS s', [membershipId, accept, CONSENT_WORDING_VERSION])).rows[0].s;
      await this.audit.record({ actorUserId: p.userId, actorRole: p.activeRole, action: accept ? 'group.joined' : 'group.declined', resourceType: 'group_member', resourceId: membershipId, outcome: s === 'not_found' ? 'denied' : 'success' }, c);
      return s;
    }, { userId: p.userId });
  }

  async leave(p: Principal, membershipId: string) {
    return this.db.tx(async (c) => {
      const ok = (await c.query<{ ok: boolean }>('SELECT group_leave($1,$2) AS ok', [membershipId, CONSENT_WORDING_VERSION])).rows[0].ok;
      await this.audit.record({ actorUserId: p.userId, actorRole: p.activeRole, action: 'group.left', resourceType: 'group_member', resourceId: membershipId, outcome: ok ? 'success' : 'denied' }, c);
      return ok;
    }, { userId: p.userId });
  }
}
