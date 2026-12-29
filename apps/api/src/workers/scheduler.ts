import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { OutboxWorker } from './outbox.worker';
import { EscalationWorker } from './escalation.worker';
import { ExpiryWorker } from './expiry.worker';
import { ReminderWorker } from './reminder.worker';
import { createLogger } from '../common/logger';

/**
 * Runs the workers inside the API process (modular monolith, SDS 4). Polling Postgres with SKIP LOCKED keeps one
 * moving part for now; BullMQ/Redis can replace the trigger later without changing the workers (change IC-07).
 * A tick never overlaps itself, and an error in one tick never stops the loop.
 */
@Injectable()
export class Scheduler implements OnApplicationShutdown {
  private timers: NodeJS.Timeout[] = [];
  private running = new Set<string>();
  private readonly log = createLogger();

  constructor(private readonly outbox: OutboxWorker, private readonly escalation: EscalationWorker, private readonly expiry: ExpiryWorker, private readonly reminders: ReminderWorker) {}

  start(opts: { outboxMs?: number; escalationMs?: number; expiryMs?: number; reminderMs?: number } = {}): void {
    if (this.timers.length) return;
    this.every('outbox', opts.outboxMs ?? 5_000, () => this.outbox.runOnce());
    this.every('escalation', opts.escalationMs ?? 30_000, () => this.escalation.runOnce());
    this.every('expiry', opts.expiryMs ?? 900_000, () => this.expiry.runOnce());
    this.every('reminders', opts.reminderMs ?? 3_600_000, () => this.reminders.runOnce());
    this.log.info({ outboxMs: opts.outboxMs ?? 5_000, escalationMs: opts.escalationMs ?? 30_000 }, 'workers started');
  }

  private every(name: string, ms: number, fn: () => Promise<unknown>) {
    const tick = async () => {
      if (this.running.has(name)) return;
      this.running.add(name);
      try { await fn(); } catch (err) { this.log.error({ err, worker: name }, 'worker tick failed'); }
      finally { this.running.delete(name); }
    };
    this.timers.push(setInterval(tick, ms));
    void tick();
  }

  stop(): void { this.timers.forEach(clearInterval); this.timers = []; }
  onApplicationShutdown(): void { this.stop(); }
}
