/**
 * DEVELOPMENT ONLY. Creates a member with a paid-up policy so the app can be explored locally.
 * Real cover only ever starts after a verified payment, which is not built (Paystack is not live),
 * so this script writes the policy directly. It refuses to run in production.
 *   usage: DEV_SEED_PHONE=08031234567 [DEV_SEED_ROLES=triage_nurse] npm run dev:seed -w @pontera/api
 * Roles other than member get an authenticator secret PROVISIONED here (printed once), as in production where
 * MFA is set up out of band and never self-served from a phone-code session.
 */
import 'reflect-metadata';
import { Client } from 'pg';
import { PLACEHOLDER_RULES, addDays, isRole } from '@pontera/shared';
import { generateTotpSecret, otpauthUri } from '../auth/totp';
import { loadEnv } from '../config/env';
import { FieldCrypto, hmacHex } from '../common/crypto';
import { normalizeNgPhone } from '../auth/phone';
import { lagosToday } from '../members/members.controller';

async function main() {
  const env = loadEnv();
  if (env.NODE_ENV === 'production') throw new Error('dev-seed refuses to run in production');
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) throw new Error('MIGRATION_DATABASE_URL is required (owner connection)');
  const phone = normalizeNgPhone(process.env.DEV_SEED_PHONE ?? '');
  if (!phone) throw new Error('set DEV_SEED_PHONE to a Nigerian mobile number');

  const roles = (process.env.DEV_SEED_ROLES ?? 'member').split(',').map((r) => r.trim());
  for (const r of roles) if (!isRole(r) || r === 'system_admin' || r === 'ai_service') throw new Error(`unsupported role ${r}`);
  const today = lagosToday();
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    const crypto = new FieldCrypto(env.FIELD_ENCRYPTION_KEYS);
    const u = await c.query<{ id: string }>(
      `INSERT INTO users(phone_blind_index, phone_enc) VALUES ($1,$2)
       ON CONFLICT (phone_blind_index) DO UPDATE SET phone_blind_index = EXCLUDED.phone_blind_index RETURNING id`,
      [hmacHex(env.BLIND_INDEX_KEY, phone), crypto.encrypt(phone, 'users.phone')]);
    const id = u.rows[0].id;
    for (const role of roles)
      await c.query(`INSERT INTO role_assignments(user_id, role) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [id, role]);
    if (roles.includes('member')) {
      // Commenced 100 days ago (past the 30 day waiting period, still inside the 90 day one), paid for a year.
      await c.query(
        `INSERT INTO policies(member_user_id, rules_version, commencement_date, paid_through)
         VALUES ($1,$2,$3,$4) ON CONFLICT (member_user_id) DO UPDATE SET commencement_date=EXCLUDED.commencement_date, paid_through=EXCLUDED.paid_through`,
        [id, PLACEHOLDER_RULES.version, addDays(today, -100), addDays(today, 265)]);
      for (const purpose of ['care_delivery', 'contact_sms'])
        await c.query(`INSERT INTO consent_records(subject_user_id, purpose, granted, wording_version, method, captured_by) SELECT $1,$2,true,'placeholder-v0','self',$1 WHERE NOT EXISTS (SELECT 1 FROM consent_records WHERE subject_user_id=$1 AND purpose=$2)`, [id, purpose]);
    }
    console.log(`dev user ready: ${phone} roles=${roles.join(',')} (rules ${PLACEHOLDER_RULES.version} = PLACEHOLDER)`);
    if (roles.some((r) => r !== 'member')) {
      const secret = generateTotpSecret();
      await c.query('UPDATE users SET totp_secret_enc=$2, totp_enrolled_at=NULL WHERE id=$1', [id, crypto.encrypt(secret, `totp:${id}`)]);
      console.log(`authenticator secret (add to an authenticator app, shown once): ${secret}`);
      console.log(`otpauth URI: ${otpauthUri(secret, phone)}`);
    }
  } finally { await c.end(); }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
