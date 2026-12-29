import { Inject, Injectable } from '@nestjs/common';
import { Role } from '@pontera/shared';
import { CHANNELS, CRYPTO, DB } from '../common/tokens';
import { Db } from '../db/db.service';
import { FieldCrypto } from '../common/crypto';
import { redactString } from '../common/redact';
import { createLogger } from '../common/logger';
import { ChannelSender } from './channels';
import { TEMPLATES, TemplateKey } from './templates';
import { Audience } from './enqueue';

/** Audiences that are members acting for themselves; everyone else is staff or an operational alert. */
/** Roles that keep a duty roster (migration 016). */
const DUTY_ROLES: Role[] = ['triage_nurse', 'physician'];

const MEMBER_AUDIENCES = new Set(['member', 'rx_member', 'delivery_member', 'consultation_member', 'lab_member']);

export interface NotifyResult { recipients: number; delivered: number; failed: number }

@Injectable()
export class NotificationService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CRYPTO) private readonly crypto: FieldCrypto,
    @Inject(CHANNELS) private readonly channels: ChannelSender[],
  ) {}

  /** One unreadable phone record must never stop everyone else being reached: skip it (the id only is logged). */
  private readable(rows: { id: string; enc: Buffer }[]): { id: string; phoneE164: string }[] {
    const out: { id: string; phoneE164: string }[] = [];
    for (const r of rows) {
      try { out.push({ id: r.id, phoneE164: this.crypto.decrypt(r.enc, 'users.phone') }); }
      catch { createLogger().warn({ userId: r.id }, 'skipping recipient: phone record cannot be decrypted'); }
    }
    return out;
  }

  /** True only if at least one configured channel really reaches people (used by health reporting). */
  get anyLive(): boolean { return this.channels.some((c) => c.live); }

  /**
   * People currently holding any of these roles (active assignment, active account). For roles that keep a duty roster
   * (triage nurse, physician) only people on duty are chosen; if nobody holding that role is on duty, everyone holding it is
   * (a page is never dropped because nobody signed in as on duty).
   */
  async recipientsFor(roles: Role[]): Promise<{ id: string; phoneE164: string }[]> {
    const rows = await this.db.query<{ id: string; role: string; phone_enc: Buffer }>(
      `SELECT DISTINCT u.id, ra.role, u.phone_enc FROM role_assignments ra JOIN users u ON u.id = ra.user_id
       WHERE ra.role = ANY($1) AND ra.revoked_at IS NULL AND ra.valid_from <= now()
         AND (ra.valid_to IS NULL OR ra.valid_to > now()) AND u.status = 'active'`, [roles]);
    const rostered = roles.filter((r) => DUTY_ROLES.includes(r));
    const onDuty = rostered.length ? await this.db.query<{ user_id: string; role: string }>('SELECT user_id, role FROM on_duty_user_ids($1)', [rostered]) : [];
    const chosen = rows.filter((r) => {
      if (!DUTY_ROLES.includes(r.role as Role)) return true;
      const duty = onDuty.filter((d) => d.role === r.role);
      return duty.length === 0 || duty.some((d) => d.user_id === r.id);
    });
    const unique = [...new Map(chosen.map((r) => [r.id, r])).values()];
    return this.readable(unique.map((r) => ({ id: r.id, enc: r.phone_enc })));
  }

  /**
   * Page everyone holding `roles`. Idempotent per (dedupeBase, user, template): a retry never re-sends to someone
   * already reached, so at-least-once processing upstream cannot spam people. Never called inside a DB transaction.
   */
  async notify(opts: { roles: Role[]; template: TemplateKey; dedupeBase: string }): Promise<NotifyResult> {
    return this.sendTo(await this.recipientsFor(opts.roles), opts.template, opts.dedupeBase);
  }

  /** Resolve a fixed audience (pharmacy staff, or the member behind an order) through a narrow database function, then send. */
  async notifyAudience(audience: Audience, template: TemplateKey, dedupeBase: string): Promise<NotifyResult> {
    if (audience.kind === 'roles') return this.notify({ roles: audience.roles, template, dedupeBase });
    const rows = await this.db.query<{ user_id: string; phone_enc: Buffer }>('SELECT user_id, phone_enc FROM notify_audience($1,$2)', [audience.kind, audience.id]);
    const people = this.readable(rows.map((r) => ({ id: r.user_id, enc: r.phone_enc })));
    // Staff are reached for their work. A member is texted only while they have agreed to it (F-85).
    return this.sendTo(MEMBER_AUDIENCES.has(audience.kind) ? await this.consenting(people, template, dedupeBase) : people, template, dedupeBase);
  }

  /** Keep only people whose latest SMS consent is a yes. The others are recorded as skipped (once), never texted. */
  private async consenting(people: { id: string; phoneE164: string }[], template: TemplateKey, dedupeBase: string) {
    if (people.length === 0) return people;
    const ok = new Set((await this.db.query<{ user_id: string }>('SELECT user_id FROM consent_granted_among($1::uuid[], $2)', [people.map((p) => p.id), 'contact_sms'])).map((r) => r.user_id));
    for (const p of people.filter((x) => !ok.has(x.id)))
      await this.db.query(`INSERT INTO notifications(dedupe_key, user_id, template, channel, status) VALUES ($1,$2,$3,'none','skipped_no_consent') ON CONFLICT (dedupe_key) DO NOTHING`, [`${dedupeBase}:${p.id}:${template}`, p.id, template]);
    return people.filter((p) => ok.has(p.id));
  }

  private async sendTo(people: { id: string; phoneE164: string }[], template: TemplateKey, dedupeBase: string): Promise<NotifyResult> {
    const opts = { template, dedupeBase };
    const result: NotifyResult = { recipients: people.length, delivered: 0, failed: 0 };
    const text = TEMPLATES[opts.template];

    for (const person of people) {
      const key = `${opts.dedupeBase}:${person.id}:${opts.template}`;
      const [prev] = await this.db.query<{ status: string }>('SELECT status FROM notifications WHERE dedupe_key=$1', [key]);
      if (prev && (prev.status === 'sent' || prev.status === 'sent_not_live')) { result.delivered++; continue; }

      let sentVia: ChannelSender | null = null;
      let lastError = this.channels.length ? 'all channels failed' : 'no channel configured';
      for (const ch of this.channels) {
        try { await ch.send(person, text); sentVia = ch; break; }
        catch (e) { lastError = `${ch.name}: ${redactString(e instanceof Error ? e.message : 'send failed')}`.slice(0, 300); }
      }
      const status = sentVia ? (sentVia.live ? 'sent' : 'sent_not_live') : (this.channels.length ? 'failed' : 'skipped_no_channel');
      await this.db.query(
        `INSERT INTO notifications(dedupe_key, user_id, template, channel, status, error) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (dedupe_key) DO UPDATE SET channel=EXCLUDED.channel, status=EXCLUDED.status, error=EXCLUDED.error,
           attempts = notifications.attempts + 1, updated_at = now()`,
        [key, person.id, opts.template, sentVia?.name ?? 'none', status, sentVia ? null : lastError]);
      if (sentVia) result.delivered++; else result.failed++;
    }
    return result;
  }
}
