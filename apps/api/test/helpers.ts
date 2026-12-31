import type { NestExpressApplication } from '@nestjs/platform-express';
import { JSON_BODY_LIMIT } from '../src/common/limits';
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import { randomBytes, randomInt } from 'crypto';
import { AppModule } from '../src/app.module';
import { loadEnv } from '../src/config/env';
import { StubSmsSender } from '../src/auth/sms';
import { Db } from '../src/db/db.service';
import { ChannelSender, Recipient } from '../src/notify/channels';
import { PaymentProvider } from '../src/payments/provider';
import { CourierProvider } from '../src/logistics/courier';
import { GeoProvider } from '../src/geo/geo';
import { LabProvider } from '../src/labs/lab';
import { TelemedicineProvider } from '../src/telemedicine/telemedicine';
import { FieldCrypto, hmacHex } from '../src/common/crypto';

// Throwaway local-dev credentials (see infra/docker-compose.yml). Test DB only.
export const OWNER_URL = process.env.TEST_OWNER_DATABASE_URL ?? 'postgres://pontera_owner:dev_owner_password@127.0.0.1:55432/pontera_test';
export const APP_URL = process.env.TEST_DATABASE_URL ?? 'postgres://pontera_app:dev_app_password@127.0.0.1:55432/pontera_test';

const k = () => randomBytes(32).toString('base64');
export const TEST_KEYS = { enc: k(), blind: k(), otp: k() };

export const testEnv = () => loadEnv({
  NODE_ENV: 'test', DATABASE_URL: APP_URL,
  FIELD_ENCRYPTION_KEYS: `v1:${TEST_KEYS.enc}`, BLIND_INDEX_KEY: TEST_KEYS.blind, OTP_HMAC_KEY: TEST_KEYS.otp,
} as NodeJS.ProcessEnv);

export interface Harness { app: INestApplication; sms: StubSmsSender; db: Db; owner: Pool; close(): Promise<void> }

export async function bootApp(extra?: { controllers?: unknown[]; channels?: ChannelSender[]; payments?: PaymentProvider; courier?: CourierProvider; telemedicine?: TelemedicineProvider; lab?: LabProvider; geo?: GeoProvider }): Promise<Harness> {
  const sms = new StubSmsSender();
  const db = new Db(APP_URL, 5);
  const mod = await Test.createTestingModule({
    imports: [AppModule.register({ env: testEnv(), sms, db, channels: extra?.channels, payments: extra?.payments, courier: extra?.courier, telemedicine: extra?.telemedicine, lab: extra?.lab, geo: extra?.geo })],
    controllers: (extra?.controllers ?? []) as never[],
  }).compile();
  const app = mod.createNestApplication<NestExpressApplication>({ rawBody: true });
  app.useBodyParser('json', { limit: JSON_BODY_LIMIT });
  await app.init();
  const owner = new Pool({ connectionString: OWNER_URL, max: 2 });
  // Each spec file generates its own random encryption keys, so people and queued messages left by an earlier spec cannot be read
  // here. Clear them so a spec only ever sees its own staff on duty and its own pending messages (this was the intermittent flake, F-95).
  await owner.query('UPDATE duty_shifts SET ended_early_at = now() WHERE ended_early_at IS NULL');
  await owner.query('UPDATE outbox_events SET processed_at = now() WHERE processed_at IS NULL AND dead_at IS NULL');
  return { app, sms, db, owner, close: async () => { await app.close(); await db.close(); await owner.end(); } };
}

export const blindIndex = (phone: string) => hmacHex(TEST_KEYS.blind, phone);
export const crypto = () => new FieldCrypto(`v1:${TEST_KEYS.enc}`);

/** Seed a user directly (owner connection) with the given roles; returns the E.164 phone. */
const used = new Set<string>();
export async function seedUser(h: Harness, roles: string[], orgId?: string, consent = true, licensed = true): Promise<{ id: string; phone: string }> {
  let phone: string;
  do { phone = `+23480${String(randomInt(10000000, 99999999))}`; } while (used.has(phone));
  used.add(phone);
  const r = await h.owner.query(`INSERT INTO users(phone_blind_index, phone_enc) VALUES ($1,$2) RETURNING id`,
    [blindIndex(phone), crypto().encrypt(phone, 'users.phone')]);
  for (const role of roles)
    await h.owner.query('INSERT INTO role_assignments(user_id, role, organisation_id) VALUES ($1,$2,$3)', [r.rows[0].id, role, orgId ?? null]);
  // doctors and nurses hold a verified practising licence by default, as onboarded staff do; pass licensed=false to test the gate
  if (licensed)
    for (const role of roles.filter((x) => x === 'physician' || x === 'triage_nurse'))
      await h.owner.query(`INSERT INTO practitioner_licences(user_id, role, body, licence_no_enc, issued_on, expires_on, status, decided_at)
        VALUES ($1,$2,$3,$4, current_date - 30, current_date + 300, 'verified', now())`, [r.rows[0].id, role, role === 'physician' ? 'MDCN' : 'NMCN', crypto().encrypt('TEST-LICENCE-0001', `licence:${r.rows[0].id}`)]);
  // members agree to care and to texts by default, as a real sign-up does; pass consent=false to test the gates
  if (consent && roles.includes('member'))
    for (const purpose of ['care_delivery', 'contact_sms'])
      await h.owner.query(`INSERT INTO consent_records(subject_user_id, purpose, granted, wording_version, method, captured_by) VALUES ($1,$2,true,'placeholder-v0','self',$1)`, [r.rows[0].id, purpose]);
  return { id: r.rows[0].id, phone };
}

/** Controllable channel: records what it sends, can fail on demand. Not a provider. */
export class FakeChannel implements ChannelSender {
  sent: { to: Recipient; text: string }[] = [];
  failAll = false;
  failFor = new Set<string>();
  constructor(public readonly name: 'sms' | 'push' | 'whatsapp' = 'sms', public live = true) {}
  async send(to: Recipient, text: string) {
    if (this.failAll || this.failFor.has(to.id)) throw new Error(`${this.name} provider error for ${to.phoneE164}`);
    this.sent.push({ to, text });
  }
  to(userId: string) { return this.sent.filter((s) => s.to.id === userId); }
}
