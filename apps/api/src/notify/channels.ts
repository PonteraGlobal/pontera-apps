import { SmsSender } from '../auth/sms';

/**
 * Delivery channels in fallback order (SDS 9.2: push, then SMS, then WhatsApp where consented).
 * Only SMS has an adapter, and its provider is not chosen or contracted: until a live SmsSender is configured the
 * system records deliveries as "sent_not_live". Push (FCM) and WhatsApp (BSP) have no adapter yet (finding F-47).
 */
export interface Recipient { id: string; phoneE164: string }
export interface ChannelSender {
  readonly name: 'sms' | 'push' | 'whatsapp';
  readonly live: boolean;
  send(to: Recipient, text: string): Promise<void>;
}

export class SmsChannel implements ChannelSender {
  readonly name = 'sms' as const;
  constructor(private readonly sms: SmsSender) {}
  get live() { return this.sms.live; }
  send(to: Recipient, text: string) { return this.sms.send(to.phoneE164, text); }
}
