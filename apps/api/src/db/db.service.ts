import { Pool, PoolClient, QueryResultRow } from 'pg';

export interface Actor { userId?: string }

/** Thin pg wrapper. Every transaction can bind the acting user so row level security applies. */
export class Db {
  readonly pool: Pool;
  constructor(connectionString: string, max = 10) {
    this.pool = new Pool({ connectionString, max });
  }

  async query<T extends QueryResultRow = QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
    return (await this.pool.query<T>(text, params)).rows;
  }

  /**
   * Run fn in a transaction. Never call external APIs inside fn (SDS 10: no open transaction
   * while waiting for a third party).
   */
  async tx<T>(fn: (c: PoolClient) => Promise<T>, actor: Actor = {}): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      // set_config(..., is_local=true) scopes the value to this transaction only.
      await c.query(`SELECT set_config('app.user_id', $1, true)`, [actor.userId ?? '']);
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  async close(): Promise<void> { await this.pool.end(); }
}
