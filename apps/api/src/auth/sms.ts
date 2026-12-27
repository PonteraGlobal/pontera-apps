/**
 * Outbound OTP/SMS port. The real provider (e.g. Termii or Sendchamp, per Decision Brief tools list)
 * is not chosen or contracted: this is STRUCTURE ONLY. Messages must never contain clinical content.
 */
export interface SmsSender {
  readonly live: boolean;
  send(toE164: string, body: string): Promise<void>;
}

/** NOT LIVE. Captures messages in memory for development and tests. Refused in production (see env.ts). */
export class StubSmsSender implements SmsSender {
  readonly live = false;
  readonly outbox: { to: string; body: string }[] = [];
  async send(to: string, body: string): Promise<void> {
    this.outbox.push({ to, body });
  }
  lastCodeFor(to: string): string | undefined {
    const m = [...this.outbox].reverse().find((x) => x.to === to);
    return m?.body.match(/\b(\d{6})\b/)?.[1];
  }
}

/**
 * NOT LIVE. DEVELOPMENT ONLY: prints the message (including the login code) to the API console so a developer
 * can sign in without an SMS provider. main.ts only selects this when NODE_ENV=development.
 */
export class DevConsoleSmsSender implements SmsSender {
  readonly live = false;
  async send(to: string, body: string): Promise<void> {
    // eslint-disable-next-line no-console
    console.log(`[DEV SMS - not sent to a real phone] to=${to} :: ${body}`);
  }
}
