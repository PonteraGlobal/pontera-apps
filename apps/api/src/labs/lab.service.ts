import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { CRYPTO, DB, ENV, LAB } from '../common/tokens';
import { Env } from '../config/env';
import { Db } from '../db/db.service';
import { FieldCrypto } from '../common/crypto';
import { AuditService } from '../audit/audit.service';
import { Principal } from '../auth/session.service';
import { enqueueNotify } from '../notify/enqueue';
import { LabProvider, LabValue } from './lab';

@Injectable()
export class LabService {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CRYPTO) private readonly crypto: FieldCrypto, @Inject(ENV) private readonly env: Env,
    @Inject(LAB) readonly lab: LabProvider, private readonly audit: AuditService) {}

  catalogue(userId: string) {
    return this.db.tx((c) => c.query(`SELECT code, name, specimen, placeholder FROM lab_catalogue WHERE active ORDER BY name`).then((r) => r.rows), { userId });
  }

  async order(p: Principal, consultationId: string, tests: string[]) {
    const uniq = [...new Set(tests)];
    return this.db.tx(async (c) => {
      const con = (await c.query<{ member_user_id: string }>(`SELECT member_user_id FROM consultations WHERE id=$1 AND status='in_progress' AND physician_user_id=$2`, [consultationId, p.userId])).rows[0];
      if (!con) throw new NotFoundException('no open consultation');
      const known = (await c.query<{ code: string }>(`SELECT code FROM lab_catalogue WHERE active AND code = ANY($1)`, [uniq])).rows.map((r) => r.code);
      const bad = uniq.filter((t) => !known.includes(t));
      if (bad.length) throw new BadRequestException(`unknown or inactive test: ${bad.join(', ')}`);
      const r = await c.query<{ id: string }>(`INSERT INTO lab_orders(consultation_id, member_user_id, physician_user_id, tests) VALUES ($1,$2,$3,$4) RETURNING id`, [consultationId, con.member_user_id, p.userId, uniq]);
      const id = r.rows[0].id;
      await c.query(`INSERT INTO outbox_events(topic, payload) VALUES ('lab.order_requested', $1::jsonb)`, [JSON.stringify({ orderId: id })]);   // ids only
      await this.audit.record({ actorUserId: p.userId, actorRole: 'physician', action: 'lab.ordered', resourceType: 'lab_order', resourceId: id, outcome: 'success', retentionClass: 'clinical_access', metadata: { tests: uniq } }, c);
      return { id, status: 'ordered', tests: uniq };
    }, { userId: p.userId });
  }

  /** Worker: send the order to the lab. Retried by the outbox with backoff if the lab is down. */
  async dispatch(orderId: string): Promise<void> {
    const job = (await this.db.query<{ tests: string[]; status: string }>('SELECT * FROM worker_lab_job($1)', [orderId]))[0];
    if (!job || job.status !== 'ordered') return;                         // already sent: safe to repeat
    let ref: string;
    try { ref = (await this.lab.createOrder({ reference: orderId, tests: job.tests })).providerRef; }
    catch { throw new ServiceUnavailableException('lab provider unavailable'); }   // outbox retries
    await this.db.tx(async (c) => {
      const ok = (await c.query<{ ok: boolean }>('SELECT lab_mark_sent($1,$2,$3) AS ok', [orderId, this.lab.name, ref])).rows[0].ok;
      if (ok) await this.audit.record({ action: 'lab.sent', outcome: 'success', resourceType: 'lab_order', resourceId: orderId, metadata: { provider: this.lab.name } }, c);
    });
  }

  list(userId: string) {
    return this.db.tx((c) => c.query(
      `SELECT id, tests, status, critical, ordered_at AS "orderedAt", resulted_at AS "resultedAt", released_at AS "releasedAt"
       FROM lab_orders ORDER BY ordered_at DESC LIMIT 100`).then((r) => r.rows), { userId });
  }

  /** The physician reads results: a clinical access, audited. */
  async detail(p: Principal, id: string) {
    return this.db.tx(async (c) => {
      const row = (await c.query<{ id: string; tests: string[]; status: string; critical: boolean; results_enc: Buffer | null }>(
        `SELECT id, tests, status, critical, results_enc FROM lab_orders WHERE id=$1`, [id])).rows[0];
      if (!row) throw new NotFoundException();
      if (!row.results_enc) return { id, tests: row.tests, status: row.status, critical: row.critical, results: null };
      await this.audit.record({ actorUserId: p.userId, actorRole: 'physician', action: 'lab.result_read', resourceType: 'lab_order', resourceId: id, outcome: 'success', retentionClass: 'clinical_access' }, c);
      return { id, tests: row.tests, status: row.status, critical: row.critical, results: JSON.parse(this.crypto.decrypt(row.results_enc, `lab:${id}:results`)) as LabValue[] };
    }, { userId: p.userId });
  }

  async release(p: Principal, id: string) {
    return this.db.tx(async (c) => {
      const ok = (await c.query<{ ok: boolean }>('SELECT release_lab_order($1) AS ok', [id])).rows[0].ok;
      if (!ok) throw new ConflictException('only the ordering physician can release a result, once, after it has arrived');
      await enqueueNotify(c, 'lab_released_member', { kind: 'lab_member', id }, `lab:${id}:released`);
      await this.audit.record({ actorUserId: p.userId, actorRole: 'physician', action: 'lab.released', resourceType: 'lab_order', resourceId: id, outcome: 'success', retentionClass: 'clinical_access' }, c);
      return { id, status: 'released' };
    }, { userId: p.userId });
  }

  async forMember(userId: string) {
    return this.db.tx(async (c) => {
      const rows = (await c.query<{ id: string; tests: string[]; results_enc: Buffer; released_at: string }>(
        `SELECT id, tests, results_enc, released_at FROM lab_orders WHERE member_user_id=$1 AND status='released' ORDER BY released_at DESC LIMIT 50`, [userId])).rows;
      return rows.map((r) => ({ id: r.id, tests: r.tests, releasedAt: r.released_at, results: JSON.parse(this.crypto.decrypt(r.results_enc, `lab:${r.id}:results`)) as LabValue[] }));
    }, { userId });
  }

  async handleWebhook(raw: Buffer | undefined, signature: string | undefined): Promise<{ status: number; outcome: string }> {
    if (!raw || !this.lab.verifySignature(raw, signature)) {
      await this.audit.record({ action: 'lab.webhook', outcome: 'denied', metadata: { reason: 'bad_signature' } });
      return { status: 401, outcome: 'bad_signature' };
    }
    const ev = this.lab.parseResult(raw);
    if (!ev) return { status: 400, outcome: 'malformed' };
    const outcome = await this.db.tx(async (c) => {
      const found = (await c.query<{ id: string }>('SELECT id FROM lab_find($1)', [ev.providerRef])).rows[0];
      // Encrypted with the order id bound in; an unknown reference still goes through the function so the event is recorded and deduped.
      const enc = this.crypto.encrypt(JSON.stringify(ev.values), `lab:${found?.id ?? 'unknown'}:results`);
      const critical = ev.values.some((v) => v.flag === 'critical');
      const row = (await c.query<{ outcome: string; order_id: string | null }>('SELECT outcome, order_id FROM lab_apply_result($1,$2,$3,$4,$5,$6)', [this.lab.name, ev.eventKey, ev.providerRef, enc, critical, ev.payloadSha256])).rows[0];
      if (row.outcome === 'resulted' && row.order_id) {
        await enqueueNotify(c, critical ? 'lab_critical_physician' : 'lab_result_physician', { kind: 'lab_physician', id: row.order_id }, `lab:${row.order_id}:resulted`);
      }
      const bad = ['invalid_transition', 'unknown_reference'].includes(row.outcome);
      await this.audit.record({ action: `lab.${row.outcome}`, outcome: bad ? 'error' : 'success', resourceType: 'lab_order', resourceId: row.order_id ?? ev.providerRef, metadata: { critical } }, c);
      return row.outcome;
    });
    return { status: 200, outcome };
  }

  /** DEVELOPMENT ONLY (mock lab): the physician plays the lab; the result goes through the signed webhook path. */
  async mockResult(p: Principal, id: string, critical: boolean) {
    const m = this.lab as unknown as { sign?: (b: Buffer) => string };
    if (this.env.NODE_ENV === 'production' || !m.sign) throw new ForbiddenException();
    const row = (await this.db.tx((c) => c.query<{ provider_ref: string | null; tests: string[]; status: string }>('SELECT provider_ref, tests, status FROM lab_orders WHERE id=$1', [id]), { userId: p.userId })).rows[0];
    if (!row) throw new NotFoundException();
    if (row.status !== 'sent' || !row.provider_ref) throw new ConflictException('the order has not reached the lab yet, or already has a result');
    const results = row.tests.map((code, i) => (critical && i === 0
      ? { code, value: '2.1', unit: 'mmol/L', low: 3.9, high: 7.8, flag: 'critical' } : { code, value: '5.2', unit: 'mmol/L', low: 3.9, high: 7.8, flag: 'normal' }));
    const body = Buffer.from(JSON.stringify({ id: `m${Date.now()}`, reference: row.provider_ref, results }));
    return this.handleWebhook(body, m.sign!(body));
  }
}
