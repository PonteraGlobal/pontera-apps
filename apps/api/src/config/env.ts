import { z } from 'zod';

const b64Key = z.string().refine((v) => {
  try { return Buffer.from(v, 'base64').length === 32; } catch { return false; }
}, 'must be base64 of exactly 32 bytes');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().url(),
  MIGRATION_DATABASE_URL: z.string().url().optional(),
  REDIS_URL: z.string().optional(),
  // "v1:<base64>,v2:<base64>" first entry encrypts; all entries decrypt (key rotation).
  FIELD_ENCRYPTION_KEYS: z.string().refine((v) => v.split(',').every((p) => {
    const [id, key] = p.split(':');
    return !!id && !!key && b64Key.safeParse(key).success;
  }), 'must be "id:base64key[,id:base64key]" with 32-byte keys'),
  BLIND_INDEX_KEY: b64Key,
  OTP_HMAC_KEY: b64Key,
  WORKERS_ENABLED: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  WEB_ORIGIN: z.string().url().default('http://localhost:3001'),
  PAYMENTS_PROVIDER: z.enum(['mock', 'paystack']).default('mock'),
  // Paystack insists on a valid-looking email. We send a made-up one per payment so no personal data leaves; example.com is reserved (no mailbox). Set to a Pontera-owned domain for real receipts.
  PAYMENT_EMAIL_DOMAIN: z.string().default('example.com'),
  PAYSTACK_SECRET_KEY: z.string().optional(),   // test or live key; also the webhook signing key (Paystack signs with it)
  PAYMENTS_MOCK_SECRET: z.string().min(16).default('dev-only-mock-payments-secret'),
  COURIER_PROVIDER: z.enum(['mock', 'sendbox']).default('mock'),   // 'sendbox' books real (staging) shipments
  SENDBOX_ACCESS_TOKEN: z.string().optional(),
  SENDBOX_MODE: z.enum(['staging', 'live']).default('staging'),
  SENDBOX_SANDBOX_URL: z.string().url().default('https://sandbox.staging.sendbox.co/shipping'),
  SENDBOX_LIVE_URL: z.string().url().default('https://live.sendbox.co/shipping'),
  SENDBOX_CONTACT_PHONE: z.string().default('+2340000000000'),   // Pontera operations line shown to riders; replace with the real one
  COURIER_WEBHOOK_TOKEN: z.string().min(24).optional(),      // secret in the callback URL (Sendbox does not sign callbacks)
  PUBLIC_API_URL: z.string().url().optional(),               // where Sendbox can reach this API, e.g. https://api.pontera.example
  COURIER_MOCK_SECRET: z.string().min(16).default('dev-only-mock-courier-secret'),
  TELEMEDICINE_PROVIDER: z.enum(['mock', 'daily']).default('mock'),   // MyItura or another vendor added behind TelemedicineProvider when chosen
  TELEMEDICINE_MOCK_SECRET: z.string().min(16).default('dev-only-mock-telemed-secret'),
  GEO_PROVIDER: z.enum(['none', 'mapbox']).default('none'),   // 'mapbox' sends coordinates (routing) and typed addresses (lookup) to Mapbox
  MAPBOX_PUBLIC_TOKEN: z.string().optional(),
  // 'totp_mvp' lets a system_admin sign in with phone code + authenticator code (no hardware key). MVP-only; the
  // default 'hardware_key' keeps the strict rule, which needs a security-key feature that is not built yet (F-91).
  // Security-key (WebAuthn) relying-party id: the site's host name. Defaults to the host of WEB_ORIGIN (localhost in development).
  WEBAUTHN_RP_ID: z.string().optional(),
  SYSADMIN_AUTH: z.enum(['hardware_key', 'totp_mvp']).default('hardware_key'),
  LAB_PROVIDER: z.enum(['mock']).default('mock'),   // a real lab partner is added behind LabProvider when chosen
  LAB_MOCK_SECRET: z.string().min(16).default('dev-only-mock-lab-secret'),
  SMS_PROVIDER: z.enum(['stub', 'sendchamp']).default('stub'),   // 'sendchamp' SENDS REAL SMS and costs money
  // Comma-separated phone numbers (+234...) that may receive REAL texts while developing. Everyone else is printed to the console, never sent.
  SMS_REAL_ALLOWLIST: z.string().optional(),
  SENDCHAMP_API_KEY: z.string().optional(),
  SENDCHAMP_BASE_URL: z.string().url().default('https://api.sendchamp.com/api/v1'),
  SENDCHAMP_SENDER_ID: z.string().min(3).max(11).default('Sendchamp'),   // register 'Pontera' with Sendchamp, then set it here
  SENDCHAMP_ROUTE: z.enum(['dnd', 'non_dnd']).default('dnd'),
  DAILY_API_KEY: z.string().optional(),
  DAILY_WEBHOOK_SECRET: z.string().optional(),     // base64 secret Daily gives when a webhook is created
}).superRefine((v, ctx) => {
  if (v.COURIER_PROVIDER === 'sendbox') {
    for (const k of ['SENDBOX_ACCESS_TOKEN', 'COURIER_WEBHOOK_TOKEN', 'PUBLIC_API_URL'] as const) if (!v[k]) ctx.addIssue({ code: 'custom', path: [k], message: 'required when COURIER_PROVIDER=sendbox' });
  }
  if (v.NODE_ENV === 'production' && v.COURIER_PROVIDER === 'mock') {
    ctx.addIssue({ code: 'custom', path: ['COURIER_PROVIDER'], message: 'mock courier is forbidden in production' });
  }
  if (v.NODE_ENV === 'production' && v.LAB_PROVIDER === 'mock') {
    ctx.addIssue({ code: 'custom', path: ['LAB_PROVIDER'], message: 'mock lab is forbidden in production' });
  }
  if (v.NODE_ENV === 'production' && v.TELEMEDICINE_PROVIDER === 'mock') {
    ctx.addIssue({ code: 'custom', path: ['TELEMEDICINE_PROVIDER'], message: 'mock telemedicine is forbidden in production' });
  }
  if (v.GEO_PROVIDER === 'mapbox' && !v.MAPBOX_PUBLIC_TOKEN) ctx.addIssue({ code: 'custom', path: ['MAPBOX_PUBLIC_TOKEN'], message: 'required when GEO_PROVIDER=mapbox' });
  if (v.SMS_PROVIDER === 'sendchamp' && !v.SENDCHAMP_API_KEY) ctx.addIssue({ code: 'custom', path: ['SENDCHAMP_API_KEY'], message: 'required when SMS_PROVIDER=sendchamp' });
  if (v.TELEMEDICINE_PROVIDER === 'daily' && !v.DAILY_API_KEY) ctx.addIssue({ code: 'custom', path: ['DAILY_API_KEY'], message: 'required when TELEMEDICINE_PROVIDER=daily' });
  if (v.PAYMENTS_PROVIDER === 'paystack' && !v.PAYSTACK_SECRET_KEY) {
    ctx.addIssue({ code: 'custom', path: ['PAYSTACK_SECRET_KEY'], message: 'required when PAYMENTS_PROVIDER=paystack' });
  }
  if (v.NODE_ENV === 'production' && v.PAYMENTS_PROVIDER === 'mock') {
    ctx.addIssue({ code: 'custom', path: ['PAYMENTS_PROVIDER'], message: 'mock payments provider is forbidden in production' });
  }
  if (v.NODE_ENV === 'production' && v.SMS_PROVIDER === 'stub') {
    ctx.addIssue({ code: 'custom', path: ['SMS_PROVIDER'], message: 'stub SMS provider is forbidden in production' });
  }
});

export type Env = z.infer<typeof schema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    // Report which variables are wrong, never their values.
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${msg}`);
  }
  return parsed.data;
}
