import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { LICENCE_BODIES, LICENCE_RENEWAL_WARNING_DAYS, Role, missingFactors } from '@pontera/shared';
import { CRYPTO, DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { FieldCrypto } from '../common/crypto';
import { AuditService } from '../audit/audit.service';
import { AuthenticatedOnly, CurrentPrincipal, RequirePermission } from '../rbac/rbac';
import { Principal } from '../auth/session.service';

const PRACTISING = ['physician', 'triage_nurse'] as const;
type Practising = (typeof PRACTISING)[number];
const isPractising = (r: string | null): r is Practising => !!r && (PRACTISING as readonly string[]).includes(r);
const lastFour = (s: string) => `••••${s.slice(-4)}`;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Practising licences: a doctor or nurse submits theirs, the Medical Director verifies it, and it must be renewed every year (placeholder rules: F-100). */
@Injectable()
export class LicenceService {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CRYPTO) private readonly crypto: FieldCrypto, private readonly audit: AuditService) {}

  /** The gate used before a doctor or nurse does anything clinical. Throws 403 LICENCE_REQUIRED unless a verified, in-date licence is on file. */
  async assertOk(userId: string, role: Practising, c?: PoolClient) {
    const rows = c ? (await c.query<{ ok: boolean }>('SELECT licence_ok($1,$2) AS ok', [userId, role])).rows : await this.db.query<{ ok: boolean }>('SELECT licence_ok($1,$2) AS ok', [userId, role]);
    if (!rows[0]?.ok) throw new ForbiddenException({ message: 'A verified practising licence that is in date is required. Open "My licence" to submit or renew it.', reason: 'LICENCE_REQUIRED' });
  }

  /** The doctor's or nurse's own registration details (name is encrypted at rest). */
  async profile(p: Principal) {
    const r = await this.db.tx((c) => c.query<{ full_name_enc: Buffer; specialty: string | null; qualification: string | null; facility: string | null; home_state: string | null }>(
      'SELECT full_name_enc, specialty, qualification, facility, home_state FROM practitioner_profiles WHERE user_id=$1', [p.userId]), { userId: p.userId });
    const x = r.rows[0];
    if (!x) return { registered: false };
    return { registered: true, fullName: this.crypto.decrypt(x.full_name_enc, `practitioner:${p.userId}`), specialty: x.specialty, qualification: x.qualification, facility: x.facility, state: x.home_state };
  }

  async register(p: Principal, b: { fullName: string; specialty?: string; qualification?: string; facility?: string; state?: string }) {
    const role = p.activeRole;
    if (!isPractising(role)) throw new ForbiddenException('doctors and nurses only');
    await this.db.tx(async (c) => {
      const r = await c.query<{ ok: boolean }>('SELECT practitioner_register($1,$2,$3,$4,$5,$6) AS ok',
        [role, this.crypto.encrypt(b.fullName, `practitioner:${p.userId}`), b.specialty ?? null, b.qualification ?? null, b.facility ?? null, b.state ?? null]);
      if (!r.rows[0].ok) throw new ForbiddenException('registration is not available for this role');
      await this.audit.record({ actorUserId: p.userId, actorRole: role, action: 'practitioner.registered', resourceType: 'practitioner', resourceId: p.userId, outcome: 'success' }, c);
    }, { userId: p.userId });
    return this.profile(p);
  }

  async mine(p: Principal) {
    const r = await this.db.tx((c) => c.query<{ id: string; role: string; body: string; licence_no_enc: Buffer; issued_on: string; expires_on: string; status: string; decision_note: string | null }>(
      `SELECT id, role, body, licence_no_enc, to_char(issued_on,'YYYY-MM-DD') AS issued_on, to_char(expires_on,'YYYY-MM-DD') AS expires_on, status, decision_note
         FROM practitioner_licences WHERE user_id=$1 ORDER BY expires_on DESC LIMIT 10`, [p.userId]), { userId: p.userId });
    const today = new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
    const items = r.rows.map((l) => ({
      id: l.id, role: l.role, body: l.body, number: lastFour(this.crypto.decrypt(l.licence_no_enc, `licence:${p.userId}`)), issuedOn: l.issued_on, expiresOn: l.expires_on,
      status: l.status, note: l.decision_note, inDate: l.issued_on <= today && l.expires_on >= today,
      daysLeft: Math.ceil((Date.parse(l.expires_on) - Date.parse(today)) / 86_400_000),
    }));
    const cur = items.find((i) => i.status === 'verified' && i.inDate);
    return { items, practising: !!cur, expiresOn: cur?.expiresOn ?? null, renewSoon: !!cur && cur.daysLeft <= LICENCE_RENEWAL_WARNING_DAYS, warnDays: LICENCE_RENEWAL_WARNING_DAYS };
  }

  async submit(p: Principal, b: { licenceNo: string; issuedOn: string; expiresOn: string; evidenceRef?: string }) {
    const role = p.activeRole;
    if (!isPractising(role)) throw new ForbiddenException('doctors and nurses only');
    if (b.expiresOn <= b.issuedOn) throw new BadRequestException('the expiry date must be after the issue date');
    const id = await this.db.tx(async (c) => {
      const r = await c.query<{ id: string | null }>('SELECT licence_submit($1,$2,$3,$4::date,$5::date,$6) AS id',
        [role, LICENCE_BODIES[role], this.crypto.encrypt(b.licenceNo, `licence:${p.userId}`), b.issuedOn, b.expiresOn, b.evidenceRef ?? null]);
      if (!r.rows[0].id) throw new BadRequestException('this licence could not be submitted: it may already have expired, or its dates cover more than about a year');
      await this.audit.record({ actorUserId: p.userId, actorRole: role, action: 'licence.submitted', resourceType: 'licence', resourceId: r.rows[0].id, outcome: 'success', retentionClass: 'clinical_access' }, c);
      return r.rows[0].id;
    }, { userId: p.userId });
    return { id, status: 'pending' };
  }

  private director(p: Principal) {
    if (p.activeRole !== 'medical_director' || missingFactors('medical_director' as Role, p.assurance).length) throw new ForbiddenException('Medical Director sign-in required');
  }

  async list(p: Principal) {
    this.director(p);
    const r = await this.db.tx((c) => c.query<{ id: string; user_id: string; role: string; body: string; licence_no_enc: Buffer; issued_on: string; expires_on: string; status: string; evidence_ref: string | null; phone_enc: Buffer }>(
      `SELECT id, user_id, role, body, licence_no_enc, to_char(issued_on,'YYYY-MM-DD') AS issued_on, to_char(expires_on,'YYYY-MM-DD') AS expires_on, status, evidence_ref, phone_enc FROM licence_list()`), { userId: p.userId });
    const names = new Map((await this.db.tx((c) => c.query<{ user_id: string; full_name_enc: Buffer }>('SELECT user_id, full_name_enc FROM practitioner_names($1::uuid[])', [r.rows.map((x) => x.user_id)]), { userId: p.userId })).rows.map((n) => [n.user_id, n.full_name_enc] as const));
    const today = new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
    return {
      warnDays: LICENCE_RENEWAL_WARNING_DAYS,
      items: r.rows.map((l) => {
        const daysLeft = Math.ceil((Date.parse(l.expires_on) - Date.parse(today)) / 86_400_000);
        let who = '••••'; try { who = lastFour(this.crypto.decrypt(l.phone_enc, 'users.phone')); } catch { /* unreadable */ }
        let no = '••••'; try { no = lastFour(this.crypto.decrypt(l.licence_no_enc, `licence:${l.user_id}`)); } catch { /* unreadable */ }
        let name: string | null = null; try { const e = names.get(l.user_id); if (e) name = this.crypto.decrypt(e, `practitioner:${l.user_id}`); } catch { /* unreadable */ }
        return { id: l.id, name, role: l.role, body: l.body, phone: who, number: no, issuedOn: l.issued_on, expiresOn: l.expires_on, status: l.status, evidenceRef: l.evidence_ref, daysLeft, expired: daysLeft < 0, expiringSoon: daysLeft >= 0 && daysLeft <= LICENCE_RENEWAL_WARNING_DAYS };
      }),
    };
  }

  async decide(p: Principal, id: string, decision: 'verified' | 'rejected' | 'revoked', note?: string) {
    this.director(p);
    const out = await this.db.tx(async (c) => {
      const r = await c.query<{ o: string }>('SELECT licence_decide($1,$2,$3) AS o', [id, decision, note ?? null]);
      await this.audit.record({ actorUserId: p.userId, actorRole: 'medical_director', action: `licence.${decision}`, resourceType: 'licence', resourceId: id, outcome: r.rows[0].o === decision ? 'success' : 'denied', retentionClass: 'clinical_access' }, c);
      return r.rows[0].o;
    }, { userId: p.userId });
    if (out === 'not_found') throw new NotFoundException();
    if (out === 'denied') throw new ForbiddenException('you cannot decide this licence');
    if (out === 'note_too_short') throw new BadRequestException('give a short reason (at least 5 characters)');
    if (out !== decision) throw new BadRequestException(`not possible in the licence's current state (${out})`);
    return { id, status: out };
  }
}

@Controller('api/v1/clinical/licence')
export class LicenceController {
  constructor(private readonly svc: LicenceService) {}

  @Get('profile') @RequirePermission('clinical', 'read')
  profile(@CurrentPrincipal() p: Principal) {
    if (!isPractising(p.activeRole)) throw new ForbiddenException('doctors and nurses only');
    return this.svc.profile(p);
  }

  @Put('profile') @HttpCode(200) @RequirePermission('clinical', 'update')
  register(@CurrentPrincipal() p: Principal, @Body() raw: unknown) {
    const t = (n: number) => z.string().trim().max(n).optional().transform((v) => v || undefined);
    const b = z.object({ fullName: z.string().trim().min(3).max(120), specialty: t(80), qualification: t(80), facility: t(120), state: t(40) }).safeParse(raw);
    if (!b.success) throw new BadRequestException('your full name is required (at least 3 characters)');
    return this.svc.register(p, b.data);
  }

  @Get('me') @RequirePermission('clinical', 'read')
  mine(@CurrentPrincipal() p: Principal) {
    if (!isPractising(p.activeRole)) throw new ForbiddenException('doctors and nurses only');
    return this.svc.mine(p);
  }

  @Post() @HttpCode(201) @RequirePermission('clinical', 'update')
  submit(@CurrentPrincipal() p: Principal, @Body() raw: unknown) {
    const b = z.object({ licenceNo: z.string().trim().min(4).max(40), issuedOn: day, expiresOn: day, evidenceRef: z.string().trim().max(200).optional() }).safeParse(raw);
    if (!b.success) throw new BadRequestException('licence number (at least 4 characters), issue date and expiry date are required');
    return this.svc.submit(p, b.data);
  }

  // Medical Director only. Not a matrix cell (the matrix gives the Medical Director governance reads): the service checks role and sign-in strength, as for second approvals.
  @Get('review') @AuthenticatedOnly()
  review(@CurrentPrincipal() p: Principal) { return this.svc.list(p); }

  @Post(':id/decision') @HttpCode(200) @AuthenticatedOnly()
  decide(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) {
    const b = z.object({ decision: z.enum(['verified', 'rejected', 'revoked']), note: z.string().trim().max(300).optional() }).safeParse(raw);
    if (!b.success) throw new BadRequestException('decision must be verified, rejected or revoked');
    return this.svc.decide(p, id, b.data.decision, b.data.note);
  }
}
