import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { DB, TELEMED } from '../common/tokens';
import { Db } from '../db/db.service';
import { AuditService } from '../audit/audit.service';
import { Principal } from '../auth/session.service';
import { enqueueNotify } from '../notify/enqueue';
import { Participant, SessionMode, TelemedicineProvider } from './telemedicine';

const LINK_TTL_SECONDS = 300;   // a join link is good for five minutes; a new one is issued each time

interface Row { id: string; status: string; provider: string | null; session_ref: string | null; session_state: string; channel: string; member_user_id: string; physician_user_id: string }

@Injectable()
export class TelemedicineService {
  constructor(@Inject(DB) private readonly db: Db, @Inject(TELEMED) readonly provider: TelemedicineProvider, private readonly audit: AuditService) {}

  private audit1(p: Principal, role: string, action: string, id: string, outcome: 'success' | 'error' | 'denied', metadata: Record<string, unknown> = {}, c?: import('pg').PoolClient) {
    return this.audit.record({ actorUserId: p.userId, actorRole: role, action, resourceType: 'consultation', resourceId: id, outcome, retentionClass: 'clinical_access', metadata }, c);
  }

  /** Physician opens the call for their own open consultation. Idempotent: a second call returns the same session. */
  async openSession(p: Principal, consultationId: string, mode: SessionMode) {
    const cur = await this.db.tx(async (c) => (await c.query<Row>(
      `SELECT id, status, provider, session_ref, session_state, channel, member_user_id, physician_user_id FROM consultations WHERE id=$1 AND physician_user_id=$2`, [consultationId, p.userId])).rows[0], { userId: p.userId });
    if (!cur) throw new NotFoundException();
    if (cur.status !== 'in_progress') throw new ConflictException('consultation is not in progress');
    if (cur.session_ref) return { id: cur.id, channel: cur.channel, state: cur.session_state, provider: cur.provider, live: this.provider.live };

    let created;
    try { created = await this.provider.createSession({ reference: consultationId, mode }); }
    catch {
      await this.audit1(p, 'physician', 'telemedicine.session_failed', consultationId, 'error', { provider: this.provider.name });
      throw new ServiceUnavailableException('the video service is unavailable; try again');
    }
    return this.db.tx(async (c) => {
      const r = await c.query(
        `UPDATE consultations SET channel=$2, provider=$3, session_ref=$4, session_state='created'
          WHERE id=$1 AND session_ref IS NULL AND status='in_progress' AND physician_user_id=$5 RETURNING id`, [consultationId, mode, this.provider.name, created.sessionRef, p.userId]);
      if (!r.rowCount) {           // lost a race: someone opened it first; use theirs
        const e = (await c.query<Row>(`SELECT id, status, provider, session_ref, session_state, channel, member_user_id, physician_user_id FROM consultations WHERE id=$1`, [consultationId])).rows[0];
        if (!e?.session_ref) throw new ConflictException('consultation is not in progress');
        return { id: e.id, channel: e.channel, state: e.session_state, provider: e.provider, live: this.provider.live };
      }
      await enqueueNotify(c, 'call_open_member', { kind: 'consultation_member', id: consultationId }, `consultation:${consultationId}:call_open`);
      await this.audit1(p, 'physician', 'telemedicine.session_created', consultationId, 'success', { mode, provider: this.provider.name }, c);
      return { id: consultationId, channel: mode, state: 'created', provider: this.provider.name, live: this.provider.live };
    }, { userId: p.userId });
  }

  /** A short-lived link for the caller, who must be the member or the physician on that consultation. */
  async joinLink(p: Principal, role: 'member' | 'physician', consultationId: string) {
    const row = await this.db.tx(async (c) => (await c.query<Row>(
      `SELECT id, status, provider, session_ref, session_state, channel, member_user_id, physician_user_id FROM consultations WHERE id=$1`, [consultationId])).rows[0], { userId: p.userId });
    // Row-level security already limits what each role can see; this is the second check.
    if (!row) throw new NotFoundException();
    const mine = role === 'member' ? row.member_user_id === p.userId : row.physician_user_id === p.userId;
    if (!mine) throw new ForbiddenException();
    if (row.status !== 'in_progress') throw new ConflictException('consultation is not in progress');
    if (!row.session_ref || row.session_state === 'ended') throw new ConflictException('no call is open for this consultation');
    const who: Participant = role === 'member' ? 'member' : 'clinician';
    const link = await this.provider.joinLink(row.session_ref, who, LINK_TTL_SECONDS);
    await this.audit1(p, role, 'telemedicine.join_link_issued', consultationId, 'success', { as: who });
    return { url: link.url, expiresAt: link.expiresAt.toISOString(), channel: row.channel, live: this.provider.live };
  }

  /** The member's open consultations: just what is needed to show a "Join" button. */
  async openForMember(userId: string) {
    const r = await this.db.tx((c) => c.query(
      `SELECT id, channel, session_state AS "state", started_at AS "startedAt" FROM consultations WHERE member_user_id=$1 AND status='in_progress' ORDER BY started_at DESC`, [userId]), { userId });
    return r.rows;
  }

  async handleWebhook(raw: Buffer | undefined, signature: string | undefined, timestamp?: string): Promise<{ status: number; outcome: string }> {
    if (!raw || !this.provider.verifySignature(raw, signature, timestamp)) {
      await this.audit.record({ action: 'telemedicine.webhook', outcome: 'denied', metadata: { reason: 'bad_signature' } });
      return { status: 401, outcome: 'bad_signature' };
    }
    const ev = this.provider.parseEvent(raw);
    if (!ev) return { status: 400, outcome: 'malformed' };
    const outcome = await this.db.tx(async (c) => {
      const q = await c.query<{ outcome: string; consultation_id: string | null }>(
        `SELECT outcome, consultation_id FROM telemedicine_apply_event($1,$2,$3,$4,$5)`, [this.provider.name, ev.eventKey, ev.sessionRef, ev.type, ev.payloadSha256]);
      const row = q.rows[0];
      const bad = ['invalid_transition', 'unknown_reference'].includes(row.outcome);
      await this.audit.record({ action: `telemedicine.${row.outcome}`, outcome: bad ? 'error' : 'success', resourceType: 'consultation', resourceId: row.consultation_id ?? ev.sessionRef, metadata: { type: ev.type } }, c);
      return row.outcome;
    });
    return { status: 200, outcome };
  }
}
