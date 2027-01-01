import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Inject, NotFoundException, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { z } from 'zod';
import { PLACEHOLDER_RED_FLAGS, QUEUE_RULES, TRIAGE_PRIORITIES } from '@pontera/shared';
import { CRYPTO, DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { FieldCrypto } from '../common/crypto';
import { AuditService } from '../audit/audit.service';
import { CurrentPrincipal, GrantedScopes, RequirePermission } from '../rbac/rbac';
import { Principal } from '../auth/session.service';
import { LicenceService } from './licence.controller';

const label = (ids: string[]) => ids.map((id) => PLACEHOLDER_RED_FLAGS.rules.find((r) => r.id === id)?.label ?? id);
const mask = (c: FieldCrypto, enc: Buffer) => { try { return `Doctor •••• ${c.decrypt(enc, 'users.phone').slice(-4)}`; } catch { return 'Doctor'; } };

/**
 * The triage desk. A nurse reads each new request, sets how urgent it is, adds a note, and sends the patient to a doctor who is on duty
 * (or to whichever doctor is free first). Emergencies jump the queue. Wait-time figures are placeholders (F-98).
 */
@Controller('api/v1/clinical/triage')
export class TriageController {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CRYPTO) private readonly crypto: FieldCrypto, private readonly audit: AuditService, private readonly licences: LicenceService) {}

  private nurse(p: Principal, scopes: string[]) {
    if (!scopes.some((s) => s === 'assigned' || s === 'governance')) throw new ForbiddenException('triage desk only');
    if (p.activeRole !== 'triage_nurse' && p.activeRole !== 'medical_director') throw new ForbiddenException('triage nurses and the Medical Director only');
  }

  @Get('board') @RequirePermission('intake', 'read')
  async board(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[]) {
    this.nurse(p, scopes);
    const { rows, docs, names } = await this.db.tx(async (c) => ({
      rows: (await c.query<{ id: string; created_at: string; red_flag_rule_ids: string[]; priority: string; triaged: boolean; assigned_physician_id: string | null; has_note: boolean }>('SELECT * FROM triage_board(100)')).rows,
      docs: (await c.query<{ user_id: string; phone_enc: Buffer; until: string; open_consultations: string; licensed: boolean }>('SELECT * FROM triage_doctors()')).rows,
      names: new Map((await c.query<{ user_id: string; full_name_enc: Buffer }>('SELECT user_id, full_name_enc FROM triage_doctor_names()')).rows.map((n) => [n.user_id, n.full_name_enc] as const)),
    }), { userId: p.userId });
    const docName = (id: string, phone: Buffer) => { try { const e = names.get(id); if (e) return `Dr ${this.crypto.decrypt(e, `practitioner:${id}`).replace(/^dr\.?\s+/i, '')}`; } catch { /* unreadable */ } return mask(this.crypto, phone); };
    const doctors = docs.map((d) => ({ id: d.user_id, name: docName(d.user_id, d.phone_enc), until: d.until, openConsultations: Number(d.open_consultations), licensed: d.licensed }));
    const nameOf = (id: string | null) => (id ? doctors.find((d) => d.id === id)?.name ?? 'A doctor' : null);
    const now = Date.now();
    const items = rows.map((r) => ({
      id: r.id, createdAt: r.created_at, waitingMinutes: Math.max(0, Math.round((now - new Date(r.created_at).getTime()) / 60000)),
      priority: r.priority, triaged: r.triaged, redFlag: r.red_flag_rule_ids.length > 0, labels: label(r.red_flag_rule_ids), assignedTo: nameOf(r.assigned_physician_id), hasNote: r.has_note,
    }));
    return {
      items, doctors,
      counts: { untriaged: items.filter((i) => !i.triaged).length, emergency: items.filter((i) => i.priority === 'emergency').length, total: items.length },
      minutesPerConsultation: QUEUE_RULES.minutesPerConsultation,
    };
  }

  /** Send a patient on: set urgency, optionally pick a doctor who is on duty, optionally leave a note for the doctor. */
  @Post(':id') @HttpCode(200) @RequirePermission('intake', 'update')
  async triage(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[], @Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) {
    this.nurse(p, scopes);
    if (p.activeRole !== 'triage_nurse') throw new ForbiddenException('triage nurses only');
    const b = z.object({ priority: z.enum(TRIAGE_PRIORITIES), doctorId: z.string().uuid().nullish(), note: z.string().trim().max(500).optional() }).safeParse(raw);
    if (!b.success) throw new BadRequestException('priority (emergency, urgent or routine) is required; the note is at most 500 characters');
    const out = await this.db.tx(async (c) => {
      const r = await c.query<{ o: string }>('SELECT triage_set($1,$2,$3,$4) AS o', [id, b.data.priority, b.data.doctorId ?? null, b.data.note ? this.crypto.encrypt(b.data.note, `triage:${id}`) : null]);
      const o = r.rows[0].o;
      if (o === 'triaged') {
        // An urgent or emergency decision answers the red-flag alert for this request: the nurse does not have to do both.
        const ack = b.data.priority !== 'routine'
          ? await c.query(`UPDATE red_flag_events SET acknowledged_by=$2, acknowledged_at=now() WHERE intake_id=$1 AND acknowledged_at IS NULL RETURNING 1`, [id, p.userId])
          : { rowCount: 0 };
        await this.audit.record({ actorUserId: p.userId, actorRole: 'triage_nurse', action: 'triage.decided', resourceType: 'intake', resourceId: id, outcome: 'success', retentionClass: 'clinical_access',
          metadata: { priority: b.data.priority, assigned: !!b.data.doctorId, note: !!b.data.note, alertAnswered: !!ack.rowCount } }, c);
      }
      return o;
    }, { userId: p.userId });
    if (out === 'not_found') throw new NotFoundException('that request is no longer waiting');
    if (out === 'licence_required') throw new ForbiddenException({ message: 'A verified practising licence that is in date is required.', reason: 'LICENCE_REQUIRED' });
    if (out === 'doctor_not_on_duty') throw new ConflictException('that doctor is not on duty now');
    if (out === 'doctor_not_licensed') throw new ConflictException('that doctor has no verified, in-date practising licence');
    if (out !== 'triaged') throw new ForbiddenException('not allowed');
    return { id, priority: b.data.priority, assigned: !!b.data.doctorId };
  }
}

/** What the patient sees while they wait: their place in line and a rough wait. Counts only. */
@Controller('api/v1/members/me')
export class MemberQueueController {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CRYPTO) private readonly crypto: FieldCrypto) {}

  private async doctorName(userId: string): Promise<string | null> {
    const r = await this.db.tx((c) => c.query<{ doctor_id: string; name_enc: Buffer }>('SELECT doctor_id, name_enc FROM my_doctor_name_enc()'), { userId });
    const x = r.rows[0];
    if (!x) return null;
    try { return this.crypto.decrypt(x.name_enc, `practitioner:${x.doctor_id}`); } catch { return null; }
  }

  /** Every complaint the member has made, newest first, with the consultation and the doctor's name (only a verified doctor is named). */
  @Get('history') @RequirePermission('intake', 'read')
  async history(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[]) {
    if (!scopes.includes('own')) throw new ForbiddenException('members only');
    const r = await this.db.tx((c) => c.query<{ intake_id: string; created_at: string; intake_status: string; complaint_enc: Buffer; consultation_id: string | null; consultation_status: string | null; started_at: string | null; ended_at: string | null; doctor_id: string | null; doctor_name_enc: Buffer | null; prescriptions: number | null; dependant_id: string | null }>('SELECT * FROM my_history(30)'), { userId: p.userId });
    const deps = new Map((await this.db.tx((c) => c.query<{ id: string; full_name_enc: Buffer; relationship: string }>(`SELECT id, full_name_enc, relationship FROM dependants`), { userId: p.userId })).rows.map((d) => [d.id, d] as const));
    return {
      items: r.rows.map((x) => {
        let text = ''; try { text = this.crypto.decrypt(x.complaint_enc, `intake:${p.userId}`); } catch { /* unreadable */ }
        const main = /^Main concern: (.*)$/m.exec(text)?.[1] ?? text.slice(0, 120);
        let doctor: string | null = null; try { if (x.doctor_name_enc && x.doctor_id) doctor = this.crypto.decrypt(x.doctor_name_enc, `practitioner:${x.doctor_id}`); } catch { /* unreadable */ }
        const state = x.consultation_status === 'completed' ? 'completed' : x.consultation_status === 'in_progress' ? 'with_doctor' : x.intake_status === 'reviewed' ? 'reviewed' : 'waiting';
        const dep = x.dependant_id ? deps.get(x.dependant_id) : undefined;
        let forWho: string | null = null; try { if (dep) forWho = `${this.crypto.decrypt(dep.full_name_enc, `dependant:${dep.id}:name`)} (${dep.relationship})`; } catch { /* unreadable */ }
        return { id: x.intake_id, forWho, madeAt: x.created_at, summary: main, state, doctor, consultationStartedAt: x.started_at, consultationEndedAt: x.ended_at, prescriptions: x.prescriptions ?? 0 };
      }),
    };
  }

  @Get('queue') @RequirePermission('intake', 'read')
  async mine(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[]) {
    if (!scopes.includes('own')) throw new ForbiddenException('members only');
    const r = await this.db.tx((c) => c.query<{ state: string; intake_id: string; priority: string | null; triaged: boolean; ahead: string; doctors_on_duty: string }>('SELECT * FROM my_queue_status()'), { userId: p.userId });
    const row = r.rows[0];
    if (!row) return { state: 'none' };
    const doctorName = await this.doctorName(p.userId);
    if (row.state === 'with_doctor') return { state: 'with_doctor', doctorName };
    const ahead = Number(row.ahead), doctors = Number(row.doctors_on_duty);
    const rounds = Math.ceil((ahead + 1) / Math.max(1, doctors));
    return {
      state: 'waiting', doctorName, priority: row.priority, triaged: row.triaged, position: ahead + 1, ahead, doctorsOnDuty: doctors,
      etaMinutes: doctors > 0 ? rounds * QUEUE_RULES.minutesPerConsultation : null,
      note: 'The wait time is an estimate. Emergencies are seen first.',
    };
  }
}
