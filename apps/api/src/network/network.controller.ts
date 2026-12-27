import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentPrincipal, GrantedScopes, RequirePermission, AuthenticatedOnly } from '../rbac/rbac';
import { Principal } from '../auth/session.service';
import { NetworkService } from './network.service';
import { DispensingPolicyService } from './dispensing-policy.service';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const parse = <T,>(schema: z.ZodType<T>, raw: unknown): T => {
  const r = schema.safeParse(raw);
  if (!r.success) throw new BadRequestException(r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return r.data;
};
const hours = z.record(z.string().regex(/^[0-6]$/), z.tuple([z.number().int().min(0).max(1439), z.number().int().min(1).max(1440)]).refine((t) => t[1] > t[0]).nullable()).nullable();
const applySchema = z.object({
  name: z.string().trim().min(2).max(120), licenceNo: z.string().trim().min(3).max(60), licenceExpiresOn: date,
  addressText: z.string().trim().min(5).max(300), state: z.string().trim().min(2).max(60),
  lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180), hours: hours.optional(), acceptsAfterHours: z.boolean().optional(),
});

/** Provider network administration: network manager (and read-only for operations). Onboarding is open to any licensed pharmacy under agreement. */
@Controller('api/v1/network/pharmacies')
export class NetworkController {
  constructor(private readonly network: NetworkService) {}

  @Post() @HttpCode(201) @RequirePermission('provider_network', 'create')
  apply(@CurrentPrincipal() p: Principal, @Body() raw: unknown) { return this.network.apply(p.userId, parse(applySchema, raw)); }

  @Get() @RequirePermission('provider_network', 'read')
  list(@CurrentPrincipal() p: Principal) { return this.network.list(p.userId); }

  @Post(':id/verify-credentials') @HttpCode(200) @RequirePermission('provider_network', 'approve')
  verify(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[], @Param('id', ParseUUIDPipe) id: string) {
    if (!scopes.includes('credentials')) throw new ForbiddenException();
    return this.network.verifyCredentials(p.userId, id);
  }

  @Post(':id/controlled-authorisation') @HttpCode(200) @RequirePermission('provider_network', 'approve')
  controlled(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[], @Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) {
    if (!scopes.includes('credentials')) throw new ForbiddenException();
    const b = parse(z.object({ reference: z.string().trim().min(3).max(100), validUntil: date }), raw);
    return this.network.authoriseControlled(p.userId, id, b.reference, b.validUntil);
  }

  @Post(':id/agreement') @HttpCode(200) @RequirePermission('provider_network', 'update')
  agreement(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) {
    return this.network.recordAgreement(p.userId, id, parse(z.object({
      termsVersion: z.string().trim().min(1).max(60), signedByName: z.string().trim().min(2).max(120), signedOn: date, validUntil: date, evidenceRef: z.string().trim().min(3).max(200),
    }), raw));
  }

  @Post(':id/suspend') @HttpCode(200) @RequirePermission('provider_network', 'update')
  suspend(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) {
    return this.network.suspend(p.userId, id, parse(z.object({ reason: z.string().trim().min(5).max(300) }), raw).reason);
  }

  @Post(':id/reactivate') @HttpCode(200) @RequirePermission('provider_network', 'update')
  reactivate(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) {
    return this.network.reactivate(p.userId, id, parse(z.object({ reason: z.string().trim().min(5).max(300) }), raw).reason);
  }
}

/** The member's side: pick a preferred pharmacy and see who would serve them. Location is used for the call only. */
@Controller('api/v1/members/me')
export class MemberPharmacyController {
  constructor(private readonly network: NetworkService) {}

  @Get('preferred-pharmacy') @RequirePermission('member_data', 'read')
  get(@CurrentPrincipal() p: Principal) { return this.network.getPreferred(p.userId); }

  @Put('preferred-pharmacy') @RequirePermission('member_data', 'update')
  set(@CurrentPrincipal() p: Principal, @Body() raw: unknown) {
    return this.network.setPreferred(p.userId, parse(z.object({ pharmacyId: z.string().uuid().nullable() }), raw).pharmacyId);
  }

  @Get('pharmacies/nearby') @RequirePermission('member_data', 'read')
  nearby(@CurrentPrincipal() p: Principal, @Query('lat') lat: string, @Query('lon') lon: string, @Query('controlled') controlled?: string) {
    const loc = { lat: Number(lat), lon: Number(lon) };
    if (lat === undefined || lon === undefined || lat === '' || lon === '') throw new BadRequestException('lat and lon are required');
    return this.network.routeFor(p.userId, loc, controlled === 'true');
  }
}

/** Dispensing policy changes: drafted by system admin, approved by Medical Director AND Compliance, then activated. */
@Controller('api/v1/admin/dispensing-policies')
export class DispensingPolicyController {
  constructor(private readonly policies: DispensingPolicyService) {}

  @Get() @RequirePermission('system_config', 'read')
  list(@CurrentPrincipal() p: Principal) { return this.policies.list(p.userId); }

  @Post() @HttpCode(201) @RequirePermission('system_config', 'create')
  draft(@CurrentPrincipal() p: Principal, @Body() raw: unknown) {
    const b = parse(z.object({ document: z.unknown(), reason: z.string().trim().min(10).max(500) }), raw);
    return this.policies.draft(p.userId, b.document, b.reason);
  }

  // Approval is not a matrix cell: the policy service checks the ACTIVE role (medical_director or compliance_dpo), full sign-in strength, and that the approver is not the author (IC-11).
  @Post(':version/approve') @HttpCode(200) @AuthenticatedOnly()
  approve(@CurrentPrincipal() p: Principal, @Param('version') version: string) { return this.policies.approve(p, version); }

  @Post(':version/activate') @HttpCode(200) @RequirePermission('system_config', 'configure')
  activate(@CurrentPrincipal() p: Principal, @Param('version') version: string) { return this.policies.activate(p.userId, version); }
}
