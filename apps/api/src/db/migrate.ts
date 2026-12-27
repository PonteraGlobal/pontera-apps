import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';

/**
 * Forward-only SQL migrations, each applied once in its own transaction and checksummed so an
 * edited, already-applied migration is detected. Run as the owner role (MIGRATION_DATABASE_URL).
 */
export async function migrate(url: string, dir = join(__dirname, 'migrations')): Promise<string[]> {
  const client = new Client({ connectionString: url });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      const sql = readFileSync(join(dir, f), 'utf8');
      const checksum = require('crypto').createHash('sha256').update(sql).digest('hex');
      const done = await client.query('SELECT checksum FROM schema_migrations WHERE name=$1', [f]);
      if (done.rowCount) {
        if (done.rows[0].checksum !== checksum) throw new Error(`migration ${f} was modified after being applied`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(name, checksum) VALUES ($1,$2)', [f, checksum]);
        await client.query('COMMIT');
        applied.push(f);
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    }
  } finally {
    await client.end();
  }
  return applied;
}

if (require.main === module) {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) { console.error('MIGRATION_DATABASE_URL is required'); process.exit(1); }
  migrate(url).then((a) => console.log(a.length ? `applied: ${a.join(', ')}` : 'up to date'))
    .catch((e) => { console.error(e.message); process.exit(1); });
}
