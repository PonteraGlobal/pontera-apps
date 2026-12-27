import matrix from './permission-matrix.v1.json';
import { Role, ROLES } from './roles';

export type Domain = (typeof matrix.domains)[number];
export type Action = (typeof matrix.actions)[number];
export type Scope = string;

type RoleGrants = Partial<Record<Domain, Partial<Record<Action, string[]>>>>;
const roleGrants = matrix.roles as unknown as Record<Role, { basis: string; grants: RoleGrants }>;

export const PERMISSION_MATRIX_VERSION: string = matrix.version;
export const PERMISSION_DOMAINS = matrix.domains as readonly Domain[];
export const PERMISSION_ACTIONS = matrix.actions as readonly Action[];

/** Scopes a single role holds for (domain, action); empty array = denied. */
export function scopesFor(role: Role, domain: Domain, action: Action): readonly Scope[] {
  return roleGrants[role]?.grants[domain]?.[action] ?? [];
}

/** Union of scopes across all roles the caller currently holds (deny by default). */
export function evaluate(roles: readonly Role[], domain: Domain, action: Action): Scope[] {
  const out = new Set<Scope>();
  for (const r of roles) for (const s of scopesFor(r, domain, action)) out.add(s);
  return [...out];
}

export function can(roles: readonly Role[], domain: Domain, action: Action, scope?: Scope): boolean {
  const scopes = evaluate(roles, domain, action);
  return scope === undefined ? scopes.length > 0 : scopes.includes(scope) || scopes.includes('any');
}

export function matrixBasis(role: Role): string {
  return roleGrants[role].basis;
}

export interface GrantRow { role: Role; domain: Domain; action: Action; scopes: string[] }
export function allGrants(): GrantRow[] {
  const rows: GrantRow[] = [];
  for (const role of ROLES) {
    const g = roleGrants[role]?.grants ?? {};
    for (const [domain, acts] of Object.entries(g))
      for (const [action, scopes] of Object.entries(acts ?? {}))
        rows.push({ role, domain: domain as Domain, action: action as Action, scopes: scopes as string[] });
  }
  return rows;
}

/** Separation of duties: the preparer of a money action may never approve it (SDS 6.2). */
export function assertMakerChecker(preparerUserId: string, approverUserId: string): void {
  if (!preparerUserId || !approverUserId) throw new Error('maker-checker: both identities required');
  if (preparerUserId === approverUserId) throw new Error('maker-checker: preparer cannot approve own action');
}
