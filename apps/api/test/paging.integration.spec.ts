import request from 'supertest';
import { Harness, bootApp, seedUser, FakeChannel } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { OutboxWorker, OUTBOX_MAX_ATTEMPTS } from '../src/workers/outbox.worker';
import { EscalationWorker, ESCALATION_REPEAT_MINUTES, ESCALATION_MAX_REPEATS } from '../src/workers/escalation.worker';
import { NotificationService } from '../src/notify/notification.service';
import { BreakGlassService } from '../src/breakglass/break-glass.service';
import { TEMPLATES } from '../src/notify/templates';

let h: Harness;
const sms = new FakeChannel('sms', true);
beforeAll(async () => { h = await bootApp({ channels: [sms] }); await h.owner.query('UPDATE duty_shifts SET ended_early_at = now() WHERE ended_early_at IS NULL'); await h.owner.query("UPDATE outbox_events SET processed_at = now() WHERE processed_at IS NULL").catch(() => undefined); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());
const outbox = () => h.app.get(OutboxWorker);
const escalation = () => h.app.get(EscalationWorker);

/** Start each test from a clean slate: no other nurses/directors, nothing pending. */
async function isolate() {
  sms.sent = []; sms.failAll = false; sms.failFor.clear();
  await h.owner.query(`UPDATE role_assignments SET revoked_at=now() WHERE role IN ('triage_nurse','medical_director','compliance_dpo') AND revoked_at IS NULL`);
  await h.owner.query(`UPDATE outbox_events SET processed_at=now() WHERE processed_at IS NULL`);
  await h.owner.query(`UPDATE red_flag_events SET acknowledged_at=now() WHERE acknowledged_at IS NULL`);
}
async function raiseFlag() {
  const m = await seedUser(h, ['member']);
  const s = await h.app.get(SessionService).create(m.id, ['otp'], null);
  const r = await http().post('/api/v1/intakes').set({ Authorization: `Bearer ${s.token}` }).send({ complaint: 'crushing chest pain and sweating' }).expect(201);
  return (await h.owner.query('SELECT id FROM red_flag_events WHERE intake_id=$1', [r.body.id])).rows[0].id as string;
}
const makeOverdue = (id: string, minutesAgo = 5) =>
  h.owner.query(`UPDATE red_flag_events SET response_due_at = now() - make_interval(mins => $2) WHERE id=$1`, [id, minutesAgo]);
const evt = async (id: string) => (await h.owner.query('SELECT * FROM red_flag_events WHERE id=$1', [id])).rows[0];
const notifs = async (like: string) => (await h.owner.query('SELECT * FROM notifications WHERE dedupe_key LIKE $1', [like])).rows;

describe('outbox relay: new red flag pages the on-duty nurses', () => {
  it('pages every active nurse exactly once, with a message that contains no clinical detail', async () => {
    await isolate();
    const n1 = await seedUser(h, ['triage_nurse']), n2 = await seedUser(h, ['triage_nurse']);
    const md = await seedUser(h, ['medical_director']), member = await seedUser(h, ['member']);
    await raiseFlag();
    const r = await outbox().runOnce();
    expect(r).toMatchObject({ claimed: 1, processed: 1, failed: 0, dead: 0 });
    expect(sms.to(n1.id)).toHaveLength(1); expect(sms.to(n2.id)).toHaveLength(1);
    expect(sms.to(md.id)).toHaveLength(0);      // MD is paged only on overdue
    expect(sms.to(member.id)).toHaveLength(0);
    expect(sms.sent[0].text).toBe(TEMPLATES.red_flag_new);
    expect(sms.sent[0].text).not.toMatch(/chest|pain|sweat|bleed|breath|seizure|\d{6,}/i);
    expect((await outbox().runOnce()).claimed).toBe(0);   // processed events are not picked up again
  });

  it('does not page disabled accounts or people whose role was revoked', async () => {
    await isolate();
    const ok = await seedUser(h, ['triage_nurse']), off = await seedUser(h, ['triage_nurse']), gone = await seedUser(h, ['triage_nurse']);
    await h.owner.query(`UPDATE users SET status='disabled' WHERE id=$1`, [off.id]);
    await h.owner.query(`UPDATE role_assignments SET revoked_at=now() WHERE user_id=$1`, [gone.id]);
    await raiseFlag(); await outbox().runOnce();
    expect(sms.to(ok.id)).toHaveLength(1); expect(sms.to(off.id)).toHaveLength(0); expect(sms.to(gone.id)).toHaveLength(0);
  });

  it('two relays running at once never double-send (lease + SKIP LOCKED)', async () => {
    await isolate();
    const n = await seedUser(h, ['triage_nurse']);
    for (let i = 0; i < 5; i++) await raiseFlag();
    const [a, b] = await Promise.all([outbox().runOnce(), outbox().runOnce()]);
    expect(a.processed + b.processed).toBe(5);
    expect(sms.to(n.id)).toHaveLength(5);
  });

  it('no recipients is a failure to retry, not a success; the event stays pending with a backoff', async () => {
    await isolate();
    await raiseFlag();
    const r = await outbox().runOnce();
    expect(r).toMatchObject({ processed: 0, failed: 1 });
    const row = (await h.owner.query(`SELECT * FROM outbox_events WHERE processed_at IS NULL AND topic='clinical.red_flag_raised'`)).rows[0];
    expect(row.attempts).toBe(1); expect(row.last_error).toMatch(/no recipients/);
    expect(new Date(row.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 20_000);
    expect((await outbox().runOnce()).claimed).toBe(0);   // backing off, not hammering
  });

  it('retries after a provider outage and then succeeds without re-paging people already reached', async () => {
    await isolate();
    const n1 = await seedUser(h, ['triage_nurse']), n2 = await seedUser(h, ['triage_nurse']);
    sms.failFor.add(n2.id);
    await raiseFlag();
    await outbox().runOnce();                  // n1 reached, n2 not: counts as delivered overall
    expect(sms.to(n1.id)).toHaveLength(1);
    const key = (await h.owner.query(`SELECT dedupe_key FROM notifications WHERE user_id=$1`, [n2.id])).rows[0].dedupe_key;
    expect((await h.owner.query('SELECT status FROM notifications WHERE dedupe_key=$1', [key])).rows[0].status).toBe('failed');
    // a later retry of the same event (for example after a crash) must not re-page n1, and must reach n2 once the outage ends
    sms.failFor.clear();
    const base = key.split(':').slice(0, 2).join(':');
    const r = await h.app.get(NotificationService).notify({ roles: ['triage_nurse'], template: 'red_flag_new', dedupeBase: base });
    expect(r).toMatchObject({ recipients: 2, delivered: 2, failed: 0 });
    expect(sms.to(n1.id)).toHaveLength(1); expect(sms.to(n2.id)).toHaveLength(1);
  });

  it('dead-letters an event that keeps failing: audited, visible, never silently dropped', async () => {
    await isolate();
    await raiseFlag();
    for (let i = 1; i <= OUTBOX_MAX_ATTEMPTS; i++) {
      await h.owner.query(`UPDATE outbox_events SET next_attempt_at = now() WHERE processed_at IS NULL AND dead_at IS NULL`);
      const r = await outbox().runOnce();
      if (i < OUTBOX_MAX_ATTEMPTS) expect(r.failed).toBe(1); else expect(r.dead).toBe(1);
    }
    const dead = (await h.owner.query(`SELECT id FROM outbox_events WHERE dead_at IS NOT NULL ORDER BY id DESC LIMIT 1`)).rows[0];
    expect((await h.owner.query(`SELECT outcome FROM audit_events WHERE action='outbox.dead_lettered' AND resource_id=$1`, [String(dead.id)])).rows).toEqual([{ outcome: 'error' }]);
    await h.owner.query(`UPDATE outbox_events SET processed_at=now() WHERE dead_at IS NOT NULL`);
  });

  it('unknown topics are retried then dead-lettered, not ignored', async () => {
    await isolate();
    await h.owner.query(`INSERT INTO outbox_events(topic, payload) VALUES ('mystery.topic','{}')`);
    expect(await outbox().runOnce()).toMatchObject({ failed: 1 });
    expect((await h.owner.query(`SELECT last_error FROM outbox_events WHERE topic='mystery.topic'`)).rows[0].last_error).toMatch(/no handler/);
    await h.owner.query(`UPDATE outbox_events SET processed_at=now() WHERE topic='mystery.topic'`);
  });

  it('break-glass events page the compliance officer', async () => {
    await isolate();
    const dpo = await seedUser(h, ['compliance_dpo']), doc = await seedUser(h, ['physician']);
    await h.app.get(BreakGlassService).open({ userId: doc.id, role: 'physician' }, 'encounter', 'e-9', 'unconscious patient, no assignment yet');
    await outbox().runOnce();
    expect(sms.to(dpo.id)).toHaveLength(1);
    expect(sms.to(dpo.id)[0].text).toBe(TEMPLATES.break_glass_opened);
  });
});

describe('channel chain and honest delivery status', () => {
  it('falls back to the next channel when the first fails, and records which one worked', async () => {
    await isolate();
    const push = new FakeChannel('push', true), wa = new FakeChannel('sms', true);
    push.failAll = true;
    const n = await seedUser(h, ['triage_nurse']);
    const { CRYPTO } = await import('../src/common/tokens');
    const chain = new NotificationService(h.db, h.app.get(CRYPTO), [push, wa]);
    const r = await chain.notify({ roles: ['triage_nurse'], template: 'red_flag_new', dedupeBase: 'chain:1' });
    expect(r.delivered).toBe(1);
    expect(wa.to(n.id)).toHaveLength(1); expect(push.sent).toHaveLength(0);
    expect((await notifs('chain:1:%'))[0]).toMatchObject({ channel: 'sms', status: 'sent' });
  });

  it('marks deliveries through a non-live channel as sent_not_live, never as sent', async () => {
    await isolate();
    const { CRYPTO } = await import('../src/common/tokens');
    const dev = new FakeChannel('sms', false);
    await seedUser(h, ['triage_nurse']);
    const svc = new NotificationService(h.db, h.app.get(CRYPTO), [dev]);
    expect(svc.anyLive).toBe(false);
    await svc.notify({ roles: ['triage_nurse'], template: 'red_flag_new', dedupeBase: 'dev:1' });
    expect((await notifs('dev:1:%'))[0].status).toBe('sent_not_live');
  });

  it('records failure when every channel fails, and skipped_no_channel when none is configured', async () => {
    await isolate();
    const { CRYPTO } = await import('../src/common/tokens');
    const bad = new FakeChannel('sms', true); bad.failAll = true;
    await seedUser(h, ['triage_nurse']);
    const r1 = await new NotificationService(h.db, h.app.get(CRYPTO), [bad]).notify({ roles: ['triage_nurse'], template: 'red_flag_new', dedupeBase: 'bad:1' });
    expect(r1).toMatchObject({ delivered: 0, failed: 1 });
    const row = (await notifs('bad:1:%'))[0];
    expect(row).toMatchObject({ status: 'failed', channel: 'none' });
    expect(row.error).not.toMatch(/\+234\d{10}/);                     // provider error text is redacted
    const r2 = await new NotificationService(h.db, h.app.get(CRYPTO), []).notify({ roles: ['triage_nurse'], template: 'red_flag_new', dedupeBase: 'none:1' });
    expect(r2.failed).toBe(1);
    expect((await notifs('none:1:%'))[0].status).toBe('skipped_no_channel');
  });

  it('health reports paging as not_live unless a live channel exists', async () => {
    const r = await http().get('/health/ready').expect(200);
    expect(r.body.paging).toBe('live');                               // this harness injects a live fake
    const h2 = await bootApp({ channels: [new FakeChannel('sms', false)] });
    expect((await request(h2.app.getHttpServer()).get('/health/ready').expect(200)).body.paging).toBe('not_live');
    await h2.close();
  });

  it('notification rows hold no phone number or message content', async () => {
    const cols = (await h.owner.query(`SELECT column_name FROM information_schema.columns WHERE table_name='notifications'`)).rows.map((r) => r.column_name);
    expect(cols.sort()).toEqual(['attempts', 'channel', 'created_at', 'dedupe_key', 'error', 'id', 'status', 'template', 'updated_at', 'user_id']);
  });

  it('every template is short and free of clinical wording', () => {
    for (const t of Object.values(TEMPLATES)) {
      expect(t.length).toBeLessThan(140);
      expect(t).not.toMatch(/chest|pain|breath|bleed|seizure|stroke|allerg|diagnos|symptom|patient|member|\d{4,}/i);
    }
  });
});

describe('overdue escalation', () => {
  it('does nothing before the deadline', async () => {
    await isolate(); await seedUser(h, ['triage_nurse']);
    await raiseFlag(); await outbox().runOnce(); sms.sent = [];
    expect(await escalation().runOnce()).toEqual({ escalated: 0, unreachable: 0 });
    expect(sms.sent).toHaveLength(0);
  });

  it('pages the nurses AND the Medical Director once the deadline passes, and audits it', async () => {
    await isolate();
    const nurse = await seedUser(h, ['triage_nurse']), md = await seedUser(h, ['medical_director']), exec = await seedUser(h, ['executive']);
    const id = await raiseFlag(); await outbox().runOnce(); sms.sent = [];
    await makeOverdue(id);
    expect(await escalation().runOnce()).toEqual({ escalated: 1, unreachable: 0 });
    expect(sms.to(nurse.id).map((s) => s.text)).toEqual([TEMPLATES.red_flag_overdue]);
    expect(sms.to(md.id).map((s) => s.text)).toEqual([TEMPLATES.red_flag_overdue]);
    expect(sms.to(exec.id)).toHaveLength(0);
    expect((await evt(id)).escalation_count).toBe(1);
    const a = (await h.owner.query(`SELECT retention_class, metadata FROM audit_events WHERE action='redflag.escalated' AND resource_id=$1`, [id])).rows[0];
    expect(a.retention_class).toBe('clinical_access'); expect(a.metadata).toMatchObject({ level: 1, recipients: 2 });
  });

  it('does not re-page inside the repeat window, repeats after it, and stops the moment someone acknowledges', async () => {
    await isolate();
    const nurse = await seedUser(h, ['triage_nurse']); await seedUser(h, ['medical_director']);
    const id = await raiseFlag(); await outbox().runOnce(); await makeOverdue(id); sms.sent = [];
    await escalation().runOnce();
    expect(sms.to(nurse.id)).toHaveLength(1);
    expect(await escalation().runOnce()).toEqual({ escalated: 0, unreachable: 0 });    // same minute: no spam
    await h.owner.query(`UPDATE red_flag_events SET escalated_at = now() - make_interval(mins => $2) WHERE id=$1`, [id, ESCALATION_REPEAT_MINUTES + 1]);
    expect((await escalation().runOnce()).escalated).toBe(1);
    expect(sms.to(nurse.id)).toHaveLength(2); expect((await evt(id)).escalation_count).toBe(2);
    await h.owner.query(`UPDATE red_flag_events SET acknowledged_at=now(), escalated_at = now() - interval '1 hour' WHERE id=$1`, [id]);
    expect(await escalation().runOnce()).toEqual({ escalated: 0, unreachable: 0 });
    expect(sms.to(nurse.id)).toHaveLength(2);
  });

  it('if nobody can be reached it records the failure and retries on the very next tick', async () => {
    await isolate();
    const nurse = await seedUser(h, ['triage_nurse']);
    const id = await raiseFlag(); await outbox().runOnce(); await makeOverdue(id); sms.sent = [];
    sms.failAll = true;
    expect(await escalation().runOnce()).toEqual({ escalated: 0, unreachable: 1 });
    expect((await evt(id)).escalation_count).toBe(0);                   // claim released
    expect((await h.owner.query(`SELECT outcome FROM audit_events WHERE action='redflag.escalation_failed' AND resource_id=$1`, [id])).rows).toEqual([{ outcome: 'error' }]);
    sms.failAll = false;
    expect(await escalation().runOnce()).toEqual({ escalated: 1, unreachable: 0 });   // immediate retry, no 15 minute wait
    expect(sms.to(nurse.id)).toHaveLength(1);
  });

  it('with nobody holding the roles at all it keeps failing visibly instead of going quiet', async () => {
    await isolate();
    const id = await raiseFlag(); await makeOverdue(id);
    for (let i = 0; i < 3; i++) expect(await escalation().runOnce()).toEqual({ escalated: 0, unreachable: 1 });
    expect((await h.owner.query(`SELECT 1 FROM audit_events WHERE action='redflag.escalation_failed' AND resource_id=$1`, [id])).rowCount).toBe(3);
  });

  it('is capped, so a case cannot page forever', async () => {
    await isolate(); await seedUser(h, ['triage_nurse']);
    const id = await raiseFlag(); await outbox().runOnce(); await makeOverdue(id);
    await h.owner.query(`UPDATE red_flag_events SET escalation_count=$2, escalated_at = now() - interval '1 hour' WHERE id=$1`, [id, ESCALATION_MAX_REPEATS]);
    expect(await escalation().runOnce()).toEqual({ escalated: 0, unreachable: 0 });
  });

  it('the worker database functions return ids only and the runtime role still cannot read cases directly', async () => {
    await isolate(); const id = await raiseFlag(); await makeOverdue(id);
    const rows = await h.db.query('SELECT * FROM worker_claim_overdue_red_flags($1,$2)', [ESCALATION_REPEAT_MINUTES, ESCALATION_MAX_REPEATS]);
    expect(Object.keys(rows[0]).sort()).toEqual(['escalation_count', 'id']);
    expect(await h.db.query('SELECT * FROM red_flag_events')).toHaveLength(0);   // no signed-in user => row policy hides everything
  });
});
