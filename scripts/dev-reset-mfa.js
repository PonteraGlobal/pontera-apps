// DEVELOPMENT ONLY. Issues a fresh authenticator key for a seeded demo staff account, so you can add it to a phone
// authenticator app (Google/Microsoft Authenticator, Authy). Updates the database and .dev/staff.json (git-ignored).
// Usage: npm run dev:reset-mfa -- <phone>          e.g. 08010000001
// Refuses to run unless NODE_ENV=development. The key it prints is a throwaway demo secret.
const fs = require('fs'); const path = require('path'); const crypto = require('crypto'); const { Client } = require('pg');
const root = path.join(__dirname, '..');
const env = Object.fromEntries(fs.readFileSync(path.join(root, '.env'), 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#') && l.includes('='))
  .map((l) => { const i = l.indexOf('='); let v = l.slice(i + 1); if (/^'.*'$/.test(v)) v = v.slice(1, -1); return [l.slice(0, i), v]; }));
if (env.NODE_ENV !== 'development') { console.error('Refusing: NODE_ENV is not "development".'); process.exit(1); }
const file = path.join(root, '.dev', 'staff.json');
if (!fs.existsSync(file)) { console.error('Run "npm run dev:seed" first.'); process.exit(1); }
const staff = JSON.parse(fs.readFileSync(file, 'utf8'));
const phone = process.argv.slice(2).find((a) => !a.startsWith('--'));
if (!phone || !staff[phone]) { console.error('Usage: npm run dev:reset-mfa -- <phone>\nKnown: ' + Object.keys(staff).join(', ')); process.exit(1); }

const [keyId, keyB64] = env.FIELD_ENCRYPTION_KEYS.split(',')[0].split(':');
function enc(plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', Buffer.from(keyB64, 'base64'), iv); c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([Buffer.from([keyId.length]), Buffer.from(keyId), iv, c.getAuthTag(), ct]);
}
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b32enc = (buf) => { let bits = '', out = ''; for (const b of buf) bits += b.toString(2).padStart(8, '0'); for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)]; return out; };
const blind = (p) => crypto.createHmac('sha256', Buffer.from(env.BLIND_INDEX_KEY, 'base64')).update(p).digest('hex');

(async () => {
  const db = new Client({ connectionString: env.MIGRATION_DATABASE_URL }); await db.connect();
  const u = await db.query('SELECT id FROM users WHERE phone_blind_index=$1', [blind('+234' + phone.slice(1))]);
  if (!u.rowCount) { console.error('No such account in the database.'); process.exit(1); }
  const secret = b32enc(crypto.randomBytes(20));
  await db.query('UPDATE users SET totp_secret_enc=$2, totp_enrolled_at=NULL WHERE id=$1', [u.rows[0].id, enc(secret, 'totp:' + u.rows[0].id)]);
  await db.query('DELETE FROM otp_challenges'); // also clears any sign-in code lockout
  staff[phone].totpSecret = secret; fs.writeFileSync(file, JSON.stringify(staff, null, 2));
  await db.end();
  console.log(`New authenticator key for ${staff[phone].role} ${phone} (demo only):\n\n  ${secret}\n`);
  console.log('Add it in your authenticator app: "Enter a setup key" -> account name "Pontera demo", key as above, type "Time based".');
  console.log(`No phone app? Run:  npm run dev:totp -- ${phone} --watch   (prints a fresh code every 5 seconds)`);
})().catch((e) => { console.error('failed:', e.message); process.exit(1); });
