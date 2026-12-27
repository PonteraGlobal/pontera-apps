// DEVELOPMENT ONLY. Clears the sign-in code history so the per-phone rate limit resets while you are testing repeatedly.
const fs = require('fs'); const path = require('path'); const { Client } = require('pg');
const env = Object.fromEntries(fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#') && l.includes('=')).map((l) => { const i = l.indexOf('='); let v = l.slice(i + 1); if (/^'.*'$/.test(v)) v = v.slice(1, -1); return [l.slice(0, i), v]; }));
if (env.NODE_ENV !== 'development') { console.error('Refusing: NODE_ENV is not "development".'); process.exit(1); }
(async () => {
  const db = new Client({ connectionString: env.MIGRATION_DATABASE_URL }); await db.connect();
  const r = await db.query('DELETE FROM otp_challenges'); await db.end();
  console.log(`Cleared ${r.rowCount} sign-in code records. You can request codes again.`);
})().catch((e) => { console.error(e.message); process.exit(1); });
