import { Pool } from 'pg';
import { Harness, bootApp, seedUser, APP_URL, OWNER_URL } from './helpers';
import { AuditService } from '../src/audit/audit.service';
import { FlagsService } from '../src/flags/flags.service';
import { BreakGlassService } from '../src/breakglass/break-glass.service';

let h: Harness;
beforeAll(async () => { h = await bootApp(); });
afterAll(async () => { await h.close(); });

describe('audit log: hash-chained and append-only', () => {
  it('links each event to the previous hash and verifies intact', async () => {
    const audit = h.app.get(AuditService);
    for (let i = 0; i < 5; i++) await audit.record({ action: `test.chain.${i}`, outcome: 'success' });
    expect(await audit.verifyChain()).toBeNull();
    const rows = (await h.owner.query('SELECT prev_hash, hash FROM audit_events ORDER BY seq')).rows;
    for (let i = 1; i < rows.length; i++) expect(rows[i].prev_hash).toBe(rows[i - 1].hash);
  });

  it('concurrent appends keep one linear, valid chain', async () => {
    const audit = h.app.get(AuditService);
    await Promise.all(Array.from({ length: 200 }, (_, i) => audit.record({ action: `test.concurrent.${i}`, outcome: 'success' })));
    expect(await audit.verifyChain()).toBeNull();
    const seqs = (await h.owner.query('SELECT seq FROM audit_events ORDER BY seq')).rows.map((r) => Number(r.seq));
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it('runtime role cannot UPDATE, DELETE or TRUNCATE audit events', async () => {
    const app = new Pool({ connectionString: APP_URL });
    await expect(app.query(`UPDATE audit_events SET outcome='success'`)).rejects.toThrow(/permission denied/);
    await expect(app.query('DELETE FROM audit_events')).rejects.toThrow(/permission denied/);
    await expect(app.query('TRUNCATE audit_events')).rejects.toThrow(/permission denied/);
    await app.end();
  });

  it('even the table owner is blocked by triggers', async () => {
    await expect(h.owner.query(`UPDATE audit_events SET action='x'`)).rejects.toThrow(/append-only/);
    await expect(h.owner.query('DELETE FROM audit_events')).rejects.toThrow(/append-only/);
    await expect(h.owner.query('TRUNCATE audit_events')).rejects.toThrow(/append-only/);
  });

  it('detects tampering made by bypassing triggers (superuser edit)', async () => {
    const audit = h.app.get(AuditService);
    await audit.record({ action: 'test.tamper', outcome: 'success' });
    const c = await h.owner.connect();
    try {
      await c.query('SET session_replication_role = replica'); // disables triggers: simulates a privileged attacker
      await c.query(`UPDATE audit_events SET outcome='denied' WHERE seq = (SELECT max(seq) FROM audit_events)`);
      await c.query('SET session_replication_role = DEFAULT');
    } finally { c.release(); }
    expect(await audit.verifyChain()).not.toBeNull();
    // repair so later tests see a consistent log: rebuild chain from the tampered row onward
    const c2 = await h.owner.connect();
    try {
      await c2.query('SET session_replication_role = replica');
      await c2.query(`UPDATE audit_events SET outcome='success' WHERE seq = (SELECT max(seq) FROM audit_events)`);
      await c2.query('SET session_replication_role = DEFAULT');
    } finally { c2.release(); }
    expect(await audit.verifyChain()).toBeNull();
  });

  it('redacts PHI keys passed in metadata', async () => {
    await h.app.get(AuditService).record({ action: 'test.redact', outcome: 'success', metadata: { phone: '+2348031234567', symptoms: 'cough', ok: 1 } });
    const r = await h.owner.query(`SELECT metadata FROM audit_events WHERE action='test.redact'`);
    expect(JSON.stringify(r.rows[0].metadata)).not.toMatch(/2348031234567|cough/);
    expect(r.rows[0].metadata.ok).toBe(1);
  });
});

describe('row level security on devices', () => {
  it('a user sees and writes only their own devices; no actor sees nothing', async () => {
    const a = await seedUser(h, ['member']), b = await seedUser(h, ['member']);
    await h.db.tx((c) => c.query(`INSERT INTO devices(user_id, fingerprint_hash) VALUES ($1,'fpA')`, [a.id]), { userId: a.id });
    await h.db.tx((c) => c.query(`INSERT INTO devices(user_id, fingerprint_hash) VALUES ($1,'fpB')`, [b.id]), { userId: b.id });
    const seenByA = await h.db.tx((c) => c.query('SELECT user_id FROM devices'), { userId: a.id });
    expect(seenByA.rows.every((r) => r.user_id === a.id)).toBe(true);
    expect(seenByA.rows).toHaveLength(1);
    const noActor = await h.db.tx((c) => c.query('SELECT * FROM devices'), {});
    expect(noActor.rows).toHaveLength(0);
    await expect(h.db.tx((c) => c.query(`INSERT INTO devices(user_id, fingerprint_hash) VALUES ($1,'x')`, [b.id]), { userId: a.id }))
      .rejects.toThrow(/row-level security/);
  });
});

describe('feature flags and AI kill switch', () => {
  it('AI is off by default and unknown flags are off', async () => {
    const f = h.app.get(FlagsService);
    expect(await f.aiAllowed('ai.intake')).toBe(false);
    expect(await f.aiAllowed('ai.executive')).toBe(false);
    expect(await f.isOn('nonexistent')).toBe(false);
  });
  it('requires master + feature on and kill switch off; kill switch wins immediately', async () => {
    const f = h.app.get(FlagsService); const u = await seedUser(h, ['medical_director']);
    const actor = { userId: u.id, role: 'medical_director' };
    await h.owner.query(`UPDATE feature_flags SET enabled=false`); // independent of other suites' state
    await f.set('ai.enabled', true, actor, 'stage A approved in test');
    await f.set('ai.intake', true, actor, 'stage A approved in test');
    expect(await f.aiAllowed('ai.intake')).toBe(true);
    expect(await f.aiAllowed('ai.executive')).toBe(false);
    await f.set('ai.kill_switch', true, actor, 'incident drill');
    expect(await f.aiAllowed('ai.intake')).toBe(false);
    await f.set('ai.kill_switch', false, actor, 'drill over');
    await f.set('ai.enabled', false, actor, 'reset after test');
    await f.set('ai.intake', false, actor, 'reset after test');
  });
  it('flag changes need a reason, reject unknown keys and are audited', async () => {
    const f = h.app.get(FlagsService); const u = await seedUser(h, ['system_admin']);
    await expect(f.set('ai.enabled', true, { userId: u.id, role: 'system_admin' }, '')).rejects.toThrow(/reason/);
    await expect(f.set('nope', true, { userId: u.id, role: 'system_admin' }, 'valid reason')).rejects.toThrow(/unknown flag/);
    const n = await h.owner.query(`SELECT count(*) FROM audit_events WHERE action='flag.changed'`);
    expect(Number(n.rows[0].count)).toBeGreaterThan(0);
  });
});

describe('break-glass', () => {
  it('requires a reason, audits with clinical retention, notifies the DPO via outbox, forbids self-review', async () => {
    const bg = h.app.get(BreakGlassService);
    const doc = await seedUser(h, ['physician']), dpo = await seedUser(h, ['compliance_dpo']);
    await expect(bg.open({ userId: doc.id, role: 'physician' }, 'encounter', 'e1', 'short')).rejects.toThrow(/reason/);
    const id = await bg.open({ userId: doc.id, role: 'physician' }, 'encounter', 'e1', 'unconscious patient, no assignment yet');
    expect(await bg.hasOpenAccess(doc.id, 'encounter', 'e1')).toBe(true);
    expect(await bg.hasOpenAccess(doc.id, 'encounter', 'other')).toBe(false);
    const a = await h.owner.query(`SELECT retention_class FROM audit_events WHERE action='breakglass.opened' AND resource_id='e1'`);
    expect(a.rows[0].retention_class).toBe('clinical_access');
    const o = await h.owner.query(`SELECT payload FROM outbox_events WHERE topic='dpo.break_glass_opened' AND payload->>'breakGlassId'=$1`, [id]);
    expect(o.rows).toHaveLength(1);
    await expect(bg.review(id, { userId: doc.id, role: 'physician' })).rejects.toThrow();   // DB CHECK: no self-review
    await bg.review(id, { userId: dpo.id, role: 'compliance_dpo' });
    await expect(bg.review(id, { userId: dpo.id, role: 'compliance_dpo' })).rejects.toThrow(/already reviewed/);
  });
});

describe('migrations', () => {
  it('detects an edited, already-applied migration', async () => {
    const { mkdtempSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('os'); const { join } = await import('path');
    const { migrate } = await import('../src/db/migrate');
    const dir = mkdtempSync(join(tmpdir(), 'mig-'));
    writeFileSync(join(dir, '900_t.sql'), 'CREATE TABLE IF NOT EXISTS mig_probe(x int);');
    await migrate(OWNER_URL, dir);
    writeFileSync(join(dir, '900_t.sql'), 'CREATE TABLE IF NOT EXISTS mig_probe(x int, y int);');
    await expect(migrate(OWNER_URL, dir)).rejects.toThrow(/modified after being applied/);
    await h.owner.query("DROP TABLE mig_probe; DELETE FROM schema_migrations WHERE name='900_t.sql'");
  });
  it('rolls back a failing migration completely', async () => {
    const { mkdtempSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('os'); const { join } = await import('path');
    const { migrate } = await import('../src/db/migrate');
    const dir = mkdtempSync(join(tmpdir(), 'mig-'));
    writeFileSync(join(dir, '901_bad.sql'), 'CREATE TABLE mig_half(x int); SELECT 1/0;');
    await expect(migrate(OWNER_URL, dir)).rejects.toThrow();
    const r = await h.owner.query(`SELECT to_regclass('mig_half') AS t`);
    expect(r.rows[0].t).toBeNull();
  });
});
