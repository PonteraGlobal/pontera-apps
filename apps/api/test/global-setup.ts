import { Client } from 'pg';
import { migrate } from '../src/db/migrate';
import { OWNER_URL } from './helpers';

/** Rebuild the pontera_test schema from scratch so tests always run against the real migrations. */
export default async function globalSetup() {
  const c = new Client({ connectionString: OWNER_URL });
  await c.connect();
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await c.query('GRANT USAGE ON SCHEMA public TO pontera_app_role');
  await c.end();
  await migrate(OWNER_URL);
}
