import {
  CanActivate, createParamDecorator, ExecutionContext, ForbiddenException, Injectable,
  SetMetadata, UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Action, Domain, Role, missingFactors, scopesFor } from '@pontera/shared';
import { SessionService, Principal } from '../auth/session.service';
import { AuditService } from '../audit/audit.service';

export const IS_PUBLIC = 'isPublic';
/** Opt out of authentication (health checks, OTP request/verify). Everything else is deny by default. */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** Marks routes that need a session but no domain permission (e.g. logout, own PIN setup). */
export const AUTHENTICATED_ONLY = 'authenticatedOnly';
export const AuthenticatedOnly = () => SetMetadata(AUTHENTICATED_ONLY, true);

export interface PermissionMeta { domain: Domain; action: Action; auditAccess?: boolean; clinical?: boolean }
export const PERMISSION = 'permission';
export const RequirePermission = (domain: Domain, action: Action, opts: { auditAccess?: boolean; clinical?: boolean } = {}) =>
  SetMetadata(PERMISSION, { domain, action, ...opts } satisfies PermissionMeta);

export const CurrentPrincipal = createParamDecorator((_d: unknown, ctx: ExecutionContext): Principal =>
  ctx.switchToHttp().getRequest().principal);
export const GrantedScopes = createParamDecorator((_d: unknown, ctx: ExecutionContext): string[] =>
  ctx.switchToHttp().getRequest().grantedScopes ?? []);

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly sessions: SessionService) {}
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()])) return true;
    const req = ctx.switchToHttp().getRequest();
    const h: string | undefined = req.headers['authorization'];
    const token = h?.startsWith('Bearer ') ? h.slice(7) : undefined;
    const principal = token ? await this.sessions.resolve(token) : null;
    if (!principal) throw new UnauthorizedException();
    req.principal = principal;
    return true;
  }
}

/**
 * Deny by default: a route with no @Public, @AuthenticatedOnly or @RequirePermission is refused.
 * Permissions are evaluated for the ACTIVE role only so duties never blend across contexts (SDS 7.1).
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly audit: AuditService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;
    const req = ctx.switchToHttp().getRequest();
    const p: Principal = req.principal;
    if (this.reflector.getAllAndOverride<boolean>(AUTHENTICATED_ONLY, targets)) return true;

    const meta = this.reflector.getAllAndOverride<PermissionMeta | undefined>(PERMISSION, targets);
    if (!meta) throw new ForbiddenException('route has no declared permission'); // fail closed

    const deny = async (reason: string, extra: Record<string, unknown> = {}): Promise<never> => {
      await this.audit.record({
        actorUserId: p.userId, actorRole: p.activeRole, action: 'rbac.denied', outcome: 'denied',
        resourceType: meta.domain, correlationId: req.headers['x-correlation-id'],
        metadata: { action: meta.action, reason, route: `${req.method} ${req.route?.path ?? ''}` },
      });
      throw new ForbiddenException({ error: reason, ...extra });
    };

    const role: Role | null = p.activeRole;
    if (!role) return deny('role_context_required', { roles: p.roles });
    const missing = missingFactors(role, p.assurance);
    if (missing.length) return deny('step_up_required', { missing });

    const scopes = scopesFor(role, meta.domain, meta.action);
    if (!scopes.length) return deny('forbidden');
    req.grantedScopes = [...scopes];

    if (meta.auditAccess || meta.clinical) {
      await this.audit.record({
        actorUserId: p.userId, actorRole: role, action: `${meta.domain}.${meta.action}`, outcome: 'success',
        resourceType: meta.domain, correlationId: req.headers['x-correlation-id'],
        retentionClass: meta.clinical ? 'clinical_access' : 'standard',
      });
    }
    return true;
  }
}
