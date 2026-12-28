#!/usr/bin/env node
/**
 * Builds docs/api/openapi.json by reading the controllers' source (TypeScript syntax tree), so the reference cannot drift from the code.
 * It records each route's method, path, path parameters, success status, summary (the comment above it) and its access rule:
 *   @RequirePermission(domain, action)  -> needs the permission-matrix cell (x-permission)
 *   @AuthenticatedOnly()                -> any signed-in user; the service makes its own decision (x-access)
 *   @Public()                           -> no sign-in (sign-in itself, health, and signed partner webhooks)
 * A route with none of these makes this script exit 1 (the API denies such routes by default; documenting them would hide a mistake).
 * Request bodies are checked by validation code in each controller; they are NOT described here (see docs/api/README.md).
 *   node scripts/gen-openapi.js          writes the file      node scripts/gen-openapi.js --check   fails if the file is out of date
 */
const ts = require('typescript'); const fs = require('fs'); const path = require('path');
const ROOT = path.join(__dirname, '..'); const SRC = path.join(ROOT, 'apps/api/src'); const OUT = path.join(ROOT, 'docs/api/openapi.json');
const HTTP = { Get: 'get', Post: 'post', Put: 'put', Patch: 'patch', Delete: 'delete' };

const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.controller.ts') ? [path.join(d, e.name)] : []);
const str = (n) => (n && ts.isStringLiteralLike(n) ? n.text : '');
const decos = (n) => (ts.canHaveDecorators(n) ? ts.getDecorators(n) ?? [] : []).map((d) => { const e = d.expression; return ts.isCallExpression(e) ? { name: e.expression.getText(), args: e.arguments } : { name: e.getText(), args: [] }; });
const human = (s) => s.replace(/([A-Z])/g, ' $1').toLowerCase().replace(/^./, (c) => c.toUpperCase());
const joinPath = (a, b) => ('/' + [a, b].filter(Boolean).join('/')).replace(/\/+/g, '/').replace(/\/$/, '') || '/';

const paths = {}; const problems = []; let count = 0;
for (const file of walk(SRC).sort()) {
  const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  sf.forEachChild((cls) => {
    if (!ts.isClassDeclaration(cls)) return;
    const c = decos(cls).find((d) => d.name === 'Controller'); if (!c) return;
    const prefix = str(c.args[0]); const tag = cls.name.getText().replace(/Controller$/, '');
    for (const m of cls.members) {
      if (!ts.isMethodDeclaration(m)) continue;
      const ds = decos(m); const verb = ds.find((d) => HTTP[d.name]); if (!verb) continue;
      const route = joinPath(prefix, str(verb.args[0])); const method = HTTP[verb.name];
      const perm = ds.find((d) => d.name === 'RequirePermission'); const authed = ds.some((d) => d.name === 'AuthenticatedOnly'); const open = ds.some((d) => d.name === 'Public');
      const code = ds.find((d) => d.name === 'HttpCode'); const status = code ? Number(code.args[0].getText()) : method === 'post' ? 201 : 200;
      const jsdoc = ts.getJSDocCommentsAndTags(m).map((j) => (ts.isJSDoc(j) ? (typeof j.comment === 'string' ? j.comment : (j.comment ?? []).map((x) => x.text).join('')) : '')).join(' ').trim();
      const line = sf.getLineAndCharacterOfPosition(m.getStart()).line + 1; const where = `${path.relative(ROOT, file).replace(/\\/g, '/')}:${line}`;
      if (!perm && !authed && !open) { problems.push(`${method.toUpperCase()} ${route} has no access rule (${where})`); continue; }
      const op = {
        operationId: `${tag}_${m.name.getText()}`, tags: [tag], summary: jsdoc || human(m.name.getText()),
        parameters: [...route.matchAll(/:(\w+)/g)].map((x) => ({ name: x[1], in: 'path', required: true, schema: { type: 'string' } })),
        responses: { [status]: { description: 'Success' }, ...(open ? {} : { 401: { description: 'Not signed in' }, 403: { description: 'Signed in, but not allowed' } }) },
        'x-source': where,
      };
      if (open) { op.security = []; op['x-access'] = 'public (no sign-in; partner webhooks are verified by signature)'; }
      else { op.security = [{ bearer: [] }]; if (perm) { op['x-permission'] = { domain: perm.args[0].getText().replace(/['"]/g, ''), action: perm.args[1].getText().replace(/['"]/g, ''), ...(perm.args[2] ? { options: perm.args[2].getText() } : {}) }; } else op['x-access'] = 'any signed-in user; the service decides'; }
      const oa = route.replace(/:(\w+)/g, '{$1}'); (paths[oa] ??= {})[method] = op; count++;
    }
  });
}
if (problems.length) { console.error('Routes without an access rule:\n' + problems.join('\n')); process.exit(1); }
const sorted = Object.fromEntries(Object.keys(paths).sort().map((k) => [k, paths[k]]));
const doc = {
  openapi: '3.0.3',
  info: { title: 'Pontera API', version: '0.1.0', description: 'Generated from the controllers by scripts/gen-openapi.js. Every route is deny-by-default: x-permission names the permission-matrix cell it needs. Request bodies are validated in code and are not described here. Placeholder rules apply throughout (see docs/findings-register.md).' },
  servers: [{ url: 'http://localhost:3000', description: 'local development' }],
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', description: 'Session token from POST /api/v1/auth/otp/verify' } } },
  paths: sorted,
};
const text = JSON.stringify(doc, null, 2) + '\n';
if (process.argv.includes('--check')) { const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n') : ''; if (cur !== text) { console.error('docs/api/openapi.json is out of date: run  node scripts/gen-openapi.js'); process.exit(1); } console.log(`openapi.json is up to date (${count} routes)`); }
else { fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, text); console.log(`wrote ${path.relative(ROOT, OUT)}: ${count} routes`); }
