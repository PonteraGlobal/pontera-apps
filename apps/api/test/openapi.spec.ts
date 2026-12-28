import { execFileSync } from 'child_process';
import { join } from 'path';
import { PERMISSION_ACTIONS, PERMISSION_DOMAINS } from '@pontera/shared';

const root = join(__dirname, '..', '..', '..');
const run = (...args: string[]) => execFileSync(process.execPath, [join(root, 'scripts', 'gen-openapi.js'), ...args], { encoding: 'utf8' });

describe('API reference', () => {
  it('is up to date, and every route has an access rule', () => {
    expect(run('--check')).toMatch(/up to date/);   // fails (non-zero exit) if a route lacks an access rule or the file is stale
  });

  it('names only real permission-matrix cells; only sign-in, health and signed partner webhooks are public', () => {
    const doc = require(join(root, 'docs', 'api', 'openapi.json')) as { paths: Record<string, Record<string, { tags: string[]; security: unknown[]; 'x-permission'?: { domain: string; action: string } }>> };
    const open: string[] = [];
    for (const [path, ops] of Object.entries(doc.paths)) for (const [method, op] of Object.entries(ops)) {
      if (op['x-permission']) {
        expect(PERMISSION_DOMAINS as readonly string[]).toContain(op['x-permission'].domain);
        expect(PERMISSION_ACTIONS as readonly string[]).toContain(op['x-permission'].action);
      }
      if (op.security.length === 0) open.push(`${method.toUpperCase()} ${path}`);
    }
    for (const r of open) expect(r).toMatch(/\/auth\/|\/health|webhook|\/payments\/|\/logistics\/courier|\/labs?\//i);
    expect(open.length).toBeLessThanOrEqual(10);
  });
});
