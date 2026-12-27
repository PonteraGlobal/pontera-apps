// DEVELOPMENT ONLY. Moves a demo member's cover start back 400 days so waiting periods are over and a consultation can be
// tried straight away. Real members are never changed this way. Usage: npm run dev:backdate -- 08031234567
const fs = require('fs'); const path = require('path'); const crypto = require('crypto'); const { Client } = require('pg');
const env = Object.fromEntries(fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#') && l.includes('=')).map((l) => { const i = l.indexOf('='); let v = l.slice(i + 1); if (/^'.*'$/.test(v)) v = v.slice(1, -1); return [l.slice(0, i), v]; }));
if (env.NODE_ENV !== 'development') { console.error('Refusing: NODE_ENV is not "development".'); process.exit(1); }
const local = process.argv[2];
if (!/^0\d{10}$/.test(local ?? '')) { console.error('Usage: npm run dev:backdate -- 08031234567'); process.exit(1); }
const blind = crypto.createHmac('sha256', Buffer.from(env.BLIND_INDEX_KEY, 'base64')).update('+234' + local.slice(1)).digest('hex');
(async () => {
  const db = new Client({ connectionString: env.MIGRATION_DATABASE_URL }); await db.connect();
  const r = await db.query(`UPDATE policies SET commencement_date = commencement_date - 400, paid_through = paid_through + 200
                             WHERE member_user_id = (SELECT id FROM users WHERE phone_blind_index=$1) RETURNING 1`, [blind]);
  console.log(r.rowCount ? 'Done: waiting periods are over for ' + local : 'No policy found. Sign in as that member and press Pay first.');
  await db.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
