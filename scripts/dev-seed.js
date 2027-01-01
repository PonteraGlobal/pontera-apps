// DEVELOPMENT ONLY. Creates one demo staff account per role (each with an authenticator secret) and two demo pharmacies,
// so every screen can be tried locally. Refuses to run unless NODE_ENV=development. Secrets are throwaway and are written
// to .dev/staff.json (git-ignored). Safe to run again: existing accounts and pharmacies are reused.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');

const root = path.join(__dirname, '..');
const env = Object.fromEntries(fs.readFileSync(path.join(root, '.env'), 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#') && l.includes('='))
  .map((l) => { const i = l.indexOf('='); let v = l.slice(i + 1); if (/^'.*'$/.test(v)) v = v.slice(1, -1); return [l.slice(0, i), v]; }));
if (env.NODE_ENV !== 'development') { console.error('Refusing to seed: NODE_ENV is not "development".'); process.exit(1); }

const [keyId, keyB64] = env.FIELD_ENCRYPTION_KEYS.split(',')[0].split(':');
function enc(plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', Buffer.from(keyB64, 'base64'), iv); c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([Buffer.from([keyId.length]), Buffer.from(keyId), iv, c.getAuthTag(), ct]);
}
const blind = (phone) => crypto.createHmac('sha256', Buffer.from(env.BLIND_INDEX_KEY, 'base64')).update(phone).digest('hex');
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b32enc = (buf) => { let bits = '', out = ''; for (const b of buf) bits += b.toString(2).padStart(8, '0'); for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)]; return out; };

const STAFF = [
  ['physician', '08010000001'], ['medical_director', '08010000002'], ['pharmacy', '08010000003'], ['pharmacy', '08010000004'],
  ['network_manager', '08010000005'], ['operations_manager', '08010000006'], ['triage_nurse', '08010000007'], ['agent_supervisor', '08010000008'], ['finance_officer', '08010000009'], ['physician', '08010000010'], ['system_admin', '08010000011'],
];
const PHARMACIES = [
  { name: 'Demo Pharmacy Ikeja', licence: 'DEMO-PH-001', addr: '3 Pharmacy Road, Ikeja, Lagos', lat: 6.5965, lon: 3.3421, staff: '08010000003' },
  { name: 'Demo Pharmacy Yaba', licence: 'DEMO-PH-002', addr: '12 Herbert Macaulay Way, Yaba, Lagos', lat: 6.5095, lon: 3.3711, staff: '08010000004' },
];

(async () => {
  const db = new Client({ connectionString: env.MIGRATION_DATABASE_URL }); await db.connect();
  const file = path.join(root, '.dev', 'staff.json'); fs.mkdirSync(path.dirname(file), { recursive: true });
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const ids = {};

  async function ensurePharmacy(p, managerId) {
    const ex = await db.query('SELECT id FROM pharmacies WHERE licence_no=$1', [p.licence]);
    if (ex.rowCount) return ex.rows[0].id;
    const r = await db.query(`INSERT INTO pharmacies(name, licence_no, licence_expires_on, address_text, state, lat, lon, status, created_by) VALUES ($1,$2,current_date+365,$3,'Lagos',$4,$5,'applied',$6) RETURNING id`,
      [p.name, p.licence, p.addr, p.lat, p.lon, managerId]);
    const id = r.rows[0].id;
    await db.query('UPDATE pharmacies SET credentials_verified_by=$2, credentials_verified_at=now() WHERE id=$1', [id, managerId]);
    await db.query(`INSERT INTO pharmacy_agreements(pharmacy_id, terms_version, signed_by_name, signed_on, valid_until, evidence_ref, recorded_by) VALUES ($1,'pharmacy-terms-placeholder-v0','Demo Representative',current_date,current_date+365,'DEMO-AGREEMENT',$2)`, [id, managerId]);
    await db.query(`UPDATE pharmacies SET status='active' WHERE id=$1`, [id]);
    return id;
  }

  const pharmacyIds = {};
  // network manager first (pharmacies reference who verified them)
  for (const [role, local] of [...STAFF].sort((a) => (a[0] === 'network_manager' ? -1 : 1))) {
    const phone = '+234' + local.slice(1);
    let u = await db.query('SELECT id FROM users WHERE phone_blind_index=$1', [blind(phone)]);
    let secret = saved[local]?.totpSecret;
    if (!u.rowCount) {
      secret = b32enc(crypto.randomBytes(20));
      u = await db.query('INSERT INTO users(phone_blind_index, phone_enc) VALUES ($1,$2) RETURNING id', [blind(phone), enc(phone, 'users.phone')]);
      await db.query('UPDATE users SET totp_secret_enc=$2 WHERE id=$1', [u.rows[0].id, enc(secret, 'totp:' + u.rows[0].id)]);
    }
    const id = u.rows[0].id; ids[local] = id;
    if (!secret) { console.error(`Account ${local} exists but its secret is not in .dev/staff.json. Delete the account or restore the file.`); process.exit(1); }
    let org = null;
    if (role === 'pharmacy') {
      const ph = PHARMACIES.find((x) => x.staff === local);
      if (!pharmacyIds[ph.licence]) pharmacyIds[ph.licence] = await ensurePharmacy(ph, ids['08010000005']);
      org = pharmacyIds[ph.licence];
    }
    const has = await db.query('SELECT 1 FROM role_assignments WHERE user_id=$1 AND role=$2 AND revoked_at IS NULL', [id, role]);
    if (!has.rowCount) await db.query('INSERT INTO role_assignments(user_id, role, organisation_id) VALUES ($1,$2,$3)', [id, role, org]);
    saved[local] = { role, phone: local, totpSecret: secret, pharmacy: org ? PHARMACIES.find((x) => x.staff === local).name : undefined };
  }
  // Demo doctor and nurse hold a verified practising licence (fake numbers) so every screen can be tried; real staff submit theirs and the Medical Director verifies it.
  for (const [role, local] of STAFF.filter(([r]) => r === 'physician' || r === 'triage_nurse')) {
    const ok = await db.query(`SELECT 1 FROM practitioner_licences WHERE user_id=$1 AND role=$2 AND status='verified' AND expires_on > current_date + 30`, [ids[local], role]);
    if (!ok.rowCount) await db.query(`INSERT INTO practitioner_licences(user_id, role, body, licence_no_enc, issued_on, expires_on, status, decided_by, decided_at, decision_note)
      VALUES ($1,$2,$3,$4,current_date - 30, current_date + 330,'verified',$5,now(),'demo licence (not real)')`, [ids[local], role, role === 'physician' ? 'MDCN' : 'NMCN', enc('DEMO-LICENCE-0001', 'licence:' + ids[local]), ids['08010000002']]);
  }
  // Retire demo pharmacies left by older test scripts so routing only picks the two seeded ones.
  const keep = PHARMACIES.map((x) => x.licence);
  const old = await db.query(`UPDATE pharmacies SET status='suspended', status_reason='old demo data' WHERE status='active' AND licence_no LIKE 'DEMO-%' AND NOT (licence_no = ANY($1)) RETURNING 1`, [keep]);
  if (old.rowCount) console.log(`Suspended ${old.rowCount} old demo pharmacies from earlier test runs.\n`);
  fs.writeFileSync(file, JSON.stringify(saved, null, 2));
  await db.end();
  console.log('Demo staff ready (secrets are in .dev/staff.json, git-ignored):\n');
  for (const v of Object.values(saved)) console.log(`  ${v.role.padEnd(20)} ${v.phone}${v.pharmacy ? '   (' + v.pharmacy + ')' : ''}`);
  console.log('\nSign in at the web app with the phone number; the SMS code appears in the API console.');
  console.log('For the authenticator code run:  npm run dev:totp -- <phone>   (add --watch to keep refreshing)');
})().catch((e) => { console.error('seed failed:', e.message); process.exit(1); });
