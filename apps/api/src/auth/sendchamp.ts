import { SmsSender } from './sms';

/**
 * Sendchamp SMS. Messages must never contain clinical content (callers' rule). The key is read from the environment and
 * never logged; error text carries the HTTP status only, never the response body (it can echo the phone number).
 * `route`: 'dnd' reaches numbers on Nigeria's Do-Not-Disturb list (needed for sign-in codes); 'non_dnd' is cheaper but may not deliver.
 */
export class SendchampSms implements SmsSender {
  readonly live = true;
  constructor(
    private readonly apiKey: string,
    private readonly senderName: string,
    private readonly baseUrl = 'https://api.sendchamp.com/api/v1',
    private readonly route: 'dnd' | 'non_dnd' = 'dnd',
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(toE164: string, body: string): Promise<void> {
    const res = await this.fetchImpl(`${this.baseUrl}/sms/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ to: [toE164.replace(/^\+/, '')], message: body, sender_name: this.senderName, route: this.route }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`sendchamp send failed with status ${res.status}`);
    const j = (await res.json().catch(() => ({}))) as { status?: string; code?: number };
    if (j.status && !['success', 'sent'].includes(String(j.status).toLowerCase())) throw new Error(`sendchamp rejected the message (${String(j.status).slice(0, 40)})`);
  }
}
