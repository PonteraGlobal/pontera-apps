import { BadRequestException, HttpException, Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { CONTRIBUTION_LIMITS, PLACEHOLDER_RULES, coverDaysFor } from '@pontera/shared';
import { DB, ENV, PAYMENTS } from '../common/tokens';
import { Env } from '../config/env';
import { Db } from '../db/db.service';
import { AuditService } from '../audit/audit.service';
import { PaymentEvent, PaymentProvider } from './provider';
import { sha256Hex } from '../common/crypto';
import { lagosToday } from '../members/members.controller';

const MAX_OPEN_INTENTS_PER_HOUR = 5;
/** Grace days per rule-set version, from the rules engine. The database never hard-codes policy numbers. */
const GRACE_BY_RULES = { [PLACEHOLDER_RULES.version]: PLACEHOLDER_RULES.graceDays };

export type SettleOutcome = 'cover_started' | 'cover_extended' | 'held_for_review' | 'amount_mismatch'
  | 'duplicate_event' | 'already_settled' | 'unknown_reference' | 'failed' | 'ignored' | 'rejected_unconfirmed';

@Injectable()
export class PaymentsService {
  constructor(@Inject(DB) private readonly db: Db, @Inject(PAYMENTS) readonly provider: PaymentProvider, private readonly audit: AuditService, @Inject(ENV) env: Env) { this.emailDomain = env.PAYMENT_EMAIL_DOMAIN; }
  private readonly emailDomain: string;

  listPlans() {
    return this.db.query(`SELECT code, name, amount_kobo AS "amountKobo", currency, period_days AS "periodDays", status FROM plans WHERE active ORDER BY amount_kobo`);
  }

  /** Create the intent first (so a webhook can never arrive for an unknown reference), then call the provider with no tx open. */
  async initiate(userId: string, planCode: string, customKobo?: number) {
    const reference = `PNT-${randomBytes(12).toString('hex').toUpperCase()}`;
    const intent = await this.db.tx(async (c) => {
      const plan = (await c.query<{ code: string; amount_kobo: string; currency: string; status: string; period_days: number }>(
        'SELECT code, amount_kobo, currency, status, period_days FROM plans WHERE code=$1 AND active', [planCode])).rows[0];
      if (!plan) throw new BadRequestException('unknown plan');
      // Flexible contribution: the member picks the amount; cover bought is that amount at the plan's daily rate (placeholder, F-96).
      let amount = Number(plan.amount_kobo); let coverDays: number | null = null;
      if (customKobo !== undefined) {
        if (customKobo < CONTRIBUTION_LIMITS.minKobo || customKobo > CONTRIBUTION_LIMITS.maxKobo) throw new BadRequestException(`the amount must be between ${CONTRIBUTION_LIMITS.minKobo / 100} and ${CONTRIBUTION_LIMITS.maxKobo / 100} naira`);
        amount = customKobo; coverDays = coverDaysFor(customKobo, Number(plan.amount_kobo), plan.period_days);
        if (coverDays < 1) throw new BadRequestException('that amount is too small to buy a day of cover');
      }
      const open = (await c.query<{ n: string }>(
        `SELECT count(*) AS n FROM payment_intents WHERE member_user_id=$1 AND status='initiated' AND created_at > now() - interval '1 hour'`, [userId])).rows[0];
      if (Number(open.n) >= MAX_OPEN_INTENTS_PER_HOUR) throw new HttpException('too many unpaid payment attempts; try again later', 429);
      await c.query(`INSERT INTO payment_intents(member_user_id, plan_code, reference, amount_kobo, currency, provider, cover_days) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [userId, plan.code, reference, amount, plan.currency, this.provider.name, coverDays]);
      await this.audit.record({ actorUserId: userId, actorRole: 'member', action: 'payment.initiated', resourceType: 'payment_intent', resourceId: reference, outcome: 'success' }, c);
      return { amountKobo: amount, currency: plan.currency, planStatus: plan.status, coverDays: coverDays ?? plan.period_days };
    }, { userId });

    try {
      // No personal data goes to the provider: the email is a synthetic address derived from our own reference.
      const r = await this.provider.initialize({ reference, amountKobo: intent.amountKobo, currency: intent.currency, email: `${reference.toLowerCase()}@${this.emailDomain}` });
      return { reference, ...intent, authorizationUrl: r.authorizationUrl, provider: this.provider.name, live: this.provider.live };
    } catch {
      await this.db.tx((c) => c.query(`UPDATE payment_intents SET status='failed' WHERE reference=$1 AND status='initiated'`, [reference]), { userId });
      throw new ServiceUnavailableException('payment provider unavailable; nothing was charged');
    }
  }

  /** A member's own intent, read under their row-level-security context. */
  async ownIntent(userId: string, reference: string) {
    const rows = await this.db.tx((c) => c.query<{ amount_kobo: string; currency: string }>(
      'SELECT amount_kobo, currency FROM payment_intents WHERE reference=$1', [reference]).then((r) => r.rows), { userId });
    return rows[0] ? { amountKobo: Number(rows[0].amount_kobo), currency: rows[0].currency } : null;
  }

  /** Entry point for a raw webhook. Signature first, parse second; the HTTP status tells the provider whether to retry. */
  async handleWebhook(rawBody: Buffer | undefined, signature: string | undefined): Promise<{ status: number; outcome: string }> {
    if (!rawBody || !this.provider.verifySignature(rawBody, signature)) {
      await this.audit.record({ action: 'payment.webhook', outcome: 'denied', metadata: { reason: 'bad_signature' } });
      return { status: 401, outcome: 'bad_signature' };
    }
    const ev = this.provider.parseEvent(rawBody);
    if (!ev) return { status: 400, outcome: 'malformed' };
    const outcome = await this.applyEvent(ev);
    return { status: 200, outcome };
  }

  /** The single settlement path. Webhooks and the dev-only mock completion both end here. */
  async applyEvent(ev: PaymentEvent): Promise<SettleOutcome> {
    if (ev.type === 'other') return 'ignored';

    if (ev.type === 'charge.success') {
      // Belt and braces: where the provider can answer, a success event is only believed if the provider confirms it.
      const confirmed = await this.provider.confirm(ev.reference);   // outside any transaction
      if (confirmed && (!confirmed.paid || confirmed.amountKobo !== ev.amountKobo || confirmed.currency !== ev.currency)) {
        await this.audit.record({ action: 'payment.event', outcome: 'denied', resourceType: 'payment_intent', resourceId: ev.reference, metadata: { reason: 'provider_did_not_confirm' } });
        return 'rejected_unconfirmed';
      }
    }

    return this.db.tx(async (c) => {
      if (ev.type === 'charge.failed') {
        const r = await c.query<{ o: string }>('SELECT fail_payment($1,$2,$3,$4,$5) AS o', [ev.provider, ev.eventKey, ev.type, ev.reference, ev.payloadSha256]);
        await this.audit.record({ action: 'payment.failed', outcome: 'success', resourceType: 'payment_intent', resourceId: ev.reference }, c);
        return (r.rows[0].o === 'duplicate_event' ? 'duplicate_event' : 'failed') as SettleOutcome;
      }
      const r = await c.query<{ outcome: SettleOutcome; intent_id: string | null; member_user_id: string | null; paid_through: string | null }>(
        `SELECT outcome, intent_id, member_user_id, to_char(paid_through,'YYYY-MM-DD') AS paid_through
         FROM settle_payment($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::date)`,
        [ev.provider, ev.eventKey, ev.type, ev.reference, ev.amountKobo, ev.currency, ev.payloadSha256, JSON.stringify(GRACE_BY_RULES), lagosToday()]);
      const row = r.rows[0];
      await this.audit.record({
        actorUserId: row.member_user_id, action: `payment.${row.outcome}`, resourceType: 'payment_intent', resourceId: ev.reference,
        outcome: ['unknown_reference', 'amount_mismatch', 'held_for_review'].includes(row.outcome) ? 'error' : 'success',
        metadata: { amountKobo: ev.amountKobo, paidThrough: row.paid_through },
      }, c);
      return row.outcome;
    });
  }

  /**
   * The member came back from the provider's page. Ask the provider whether THEIR reference was really paid and, if so, settle it
   * through the same path as a webhook (same dedupe key, so a webhook arriving later changes nothing). Needs no public web address.
   */
  async confirmReturn(userId: string, reference: string): Promise<{ outcome: string }> {
    const intent = await this.ownIntent(userId, reference);
    if (!intent) throw new NotFoundException();
    const c = await this.provider.confirm(reference);
    if (!c) throw new BadRequestException('this payment provider cannot be asked to confirm');
    if (!c.paid) return { outcome: 'not_paid_yet' };
    const outcome = await this.applyEvent({ provider: this.provider.name, eventKey: `charge.success:verify-${reference}`, type: 'charge.success', reference, amountKobo: c.amountKobo, currency: c.currency, payloadSha256: sha256Hex(`verify:${reference}:${c.amountKobo}`) });
    return { outcome };
  }

  async wallet(userId: string) {
    return this.db.tx(async (c) => {
      const bal = (await c.query<{ b: string | null }>('SELECT COALESCE(sum(amount_kobo),0) AS b FROM ledger_entries WHERE member_user_id=$1', [userId])).rows[0];
      const entries = (await c.query(
        `SELECT id, entry_type AS "entryType", amount_kobo AS "amountKobo", currency, created_at AS "createdAt"
         FROM ledger_entries WHERE member_user_id=$1 ORDER BY id DESC LIMIT 50`, [userId])).rows;
      const payments = (await c.query(
        `SELECT reference, amount_kobo AS "amountKobo", status, created_at AS "createdAt" FROM payment_intents
         WHERE member_user_id=$1 ORDER BY created_at DESC LIMIT 20`, [userId])).rows;
      // Read-only view over the ledger. It holds no funds and nothing here can spend it (D-13).
      return { totalContributedKobo: Number(bal.b), currency: 'NGN', entries, payments, note: 'read-only contribution view' };
    }, { userId });
  }

  /** Finance review queue: money received that did not become cover. Database policy limits this to finance officers. */
  async held(userId: string) {
    return this.db.tx((c) => c.query(
      `SELECT reference, amount_kobo AS "amountKobo", status, created_at AS "createdAt", settled_at AS "settledAt"
       FROM payment_intents WHERE status IN ('amount_mismatch','held_for_review') ORDER BY created_at LIMIT 200`).then((r) => r.rows), { userId });
  }
}
