import request from 'supertest';
import { Harness, bootApp, seedUser } from './helpers';
import { SessionService } from '../src/auth/session.service';
import { ReminderWorker } from '../src/workers/reminder.worker';
import { OutboxWorker } from '../src/workers/outbox.worker';
import { lagosToday } from '../src/members/members.controller';
import { addDays } from '@pontera/shared';

let h: Harness;
beforeAll(async () => { h = await bootApp(); });
afterAll(async () => { await h.close(); });
const http = () => request(h.app.getHttpServer());

async function memberWithRhythm() {
  const u = await seedUser(h, ['member']);
  const s = await h.app.get(SessionService).create(u.id, ['otp'], null);
  const auth = { Authorization: `Bearer ${s.token}` };
  await http().put('/api/v1/members/me/profile').set(auth).send({ contribution: { interval: 'weekly', amountKobo: 50000 } }).expect(200);
  return { ...u, auth };
}
const policy = (id: string, through: string) => h.owner.query(`INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through) VALUES ($1,'v1',$2,$3)`, [id, addDays(through, -30), through]);
const queued = async (template: string, id: string) => (await h.owner.query(`SELECT 1 FROM outbox_events WHERE payload->>'template'=$1 AND payload->'audience'->>'id'=$2`, [template, id])).rowCount;

describe('reminders', () => {
  it('reminds a member whose cover is due, once per period, and only those with a rhythm', async () => {
    const due = await memberWithRhythm();
    const far = await memberWithRhythm();
    await policy(due.id, addDays(lagosToday(), 1));
    await policy(far.id, addDays(lagosToday(), 20));
    const w = h.app.get(ReminderWorker);
    expect((await w.runOnce()).contribution).toBeGreaterThanOrEqual(1);
    expect(await queued('contribution_due', due.id)).toBe(1);
    expect(await queued('contribution_due', far.id)).toBe(0);
    await w.runOnce();
    expect(await queued('contribution_due', due.id)).toBe(1);           // second run: no second reminder
    await h.app.get(OutboxWorker).runOnce();
    const n = await h.owner.query(`SELECT status FROM notifications WHERE user_id=$1 AND template='contribution_due'`, [due.id]);
    expect(n.rows.map((r) => r.status)).toEqual(['sent_not_live']);      // the stub never texts anyone
  });
});
