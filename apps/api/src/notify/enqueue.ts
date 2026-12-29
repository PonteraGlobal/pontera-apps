import { PoolClient } from 'pg';
import { Role } from '@pontera/shared';
import { TemplateKey } from './templates';

export type Audience =
  | { kind: 'roles'; roles: Role[] }
  | { kind: 'pharmacy_staff' | 'member' | 'rx_member' | 'delivery_member' | 'consultation_member' | 'lab_physician' | 'lab_member'; id: string };

/**
 * Queue a notification in the SAME transaction as the change that caused it (transactional outbox), so it is sent
 * if and only if the change committed. The payload holds ids and a template name only: never names, medicines or addresses.
 * `dedupeBase` must be stable for the event so a retry never messages anyone twice.
 */
export function enqueueNotify(c: PoolClient, template: TemplateKey, audience: Audience, dedupeBase: string) {
  return c.query(`INSERT INTO outbox_events(topic, payload) VALUES ('notify.requested', $1::jsonb)`, [JSON.stringify({ template, audience, dedupeBase })]);
}
