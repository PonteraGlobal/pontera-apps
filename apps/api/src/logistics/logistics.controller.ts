import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, NotFoundException, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { AuthenticatedOnly, CurrentPrincipal, GrantedScopes, Public, RequirePermission } from '../rbac/rbac';
import { Principal } from '../auth/session.service';
import { ASSOCIATIONS, CONTRIBUTION_INTERVALS, CONTRIBUTION_LIMITS, NG_STATES, SEX_VALUES, TRIAGE_PRIORITIES } from '@pontera/shared';
import { LogisticsService } from './logistics.service';

const parse = <T,>(schema: z.ZodType<T>, raw: unknown): T => {
  const r = schema.safeParse(raw);
  if (!r.success) throw new BadRequestException(r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return r.data;
};
const reason = z.object({ reason: z.string().trim().min(5).max(300) });
const issueSchema = z.object({
  items: z.array(z.object({ name: z.string().trim().min(1).max(120), dose: z.string().trim().min(1).max(60), instructions: z.string().trim().min(1).max(300) })).min(1).max(20),
  drugClass: z.string().regex(/^[a-z0-9_]{1,40}$/), daysSupply: z.number().int().min(1).max(365), refills: z.number().int().min(0).max(12), delivery: z.boolean(),
});

@Controller('api/v1/members/me')
export class MemberLogisticsController {
  constructor(private readonly logistics: LogisticsService) {}

  @Get('profile') @RequirePermission('member_data', 'read')
  profile(@CurrentPrincipal() p: Principal) { return this.logistics.getProfile(p.userId); }

  @Put('profile') @RequirePermission('member_data', 'update')
  setProfile(@CurrentPrincipal() p: Principal, @Body() raw: unknown) {
    const b = parse(z.object({
      dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      address: z.object({ addressText: z.string().trim().min(5).max(300), lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180), approximate: z.boolean().optional() }).optional(),
      registration: z.object({
        fullName: z.string().trim().min(2).max(120), dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), sex: z.enum(SEX_VALUES),
        state: z.string().trim().min(2).max(40), town: z.string().trim().min(2).max(80), occupation: z.string().trim().min(2).max(80), association: z.string().trim().min(2).max(40),
      }).optional(),
      contribution: z.object({ interval: z.enum(CONTRIBUTION_INTERVALS), amountKobo: z.number().int().min(CONTRIBUTION_LIMITS.minKobo).max(CONTRIBUTION_LIMITS.maxKobo) }).optional(),
    }), raw);
    return this.logistics.setProfile(p.userId, b);
  }

  /** Lists the app needs to draw its forms: one source of truth, so the web and mobile apps never drift. */
  @Get('reference') @RequirePermission('member_data', 'read')
  reference() {
    return { states: NG_STATES.map((s) => ({ name: s.name, capital: s.capital, lat: s.lat, lon: s.lon })), associations: ASSOCIATIONS, sexes: SEX_VALUES, contributionIntervals: CONTRIBUTION_INTERVALS, contributionLimits: CONTRIBUTION_LIMITS, priorities: TRIAGE_PRIORITIES };
  }

  @Get('prescriptions') @RequirePermission('prescription', 'read')
  prescriptions(@CurrentPrincipal() p: Principal) { return this.logistics.forMember(p.userId); }

  /** DEVELOPMENT ONLY (mock courier): the member plays the rider; the event goes through the signed webhook path. */
  @Post('deliveries/:id/mock-courier') @HttpCode(200) @RequirePermission('member_data', 'update')
  mockCourier(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) {
    const b = parse(z.object({ step: z.enum(['picked_up', 'delivered', 'failed']), wrongCode: z.boolean().optional() }), raw);
    return this.logistics.mockCourierStep(p.userId, id, b.step, { wrongCode: b.wrongCode });
  }
}

/** Physician: consultation and prescribing (matrix: prescription create/read on assigned patients; IC-13). */
@Controller('api/v1/clinical')
export class PrescribingController {
  constructor(private readonly logistics: LogisticsService) {}

  @Post('consultations') @HttpCode(201) @RequirePermission('prescription', 'create', { clinical: true })
  start(@CurrentPrincipal() p: Principal, @Body() raw: unknown) { return this.logistics.startConsultation(p, parse(z.object({ intakeId: z.string().uuid() }), raw).intakeId); }

  @Post('consultations/:id/complete') @HttpCode(200) @RequirePermission('prescription', 'create', { clinical: true })
  complete(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) { return this.logistics.completeConsultation(p, id); }

  @Post('consultations/:id/prescriptions') @HttpCode(201) @RequirePermission('prescription', 'create', { clinical: true })
  issue(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) { return this.logistics.issue(p, id, parse(issueSchema, raw)); }

  @Get('consultations') @RequirePermission('prescription', 'read', { clinical: true })
  openConsultations(@CurrentPrincipal() p: Principal) {
    if (p.activeRole !== 'physician') throw new ForbiddenException('physicians only');
    return this.logistics.openConsultations(p.userId);
  }

  @Get('approvals') @AuthenticatedOnly()
  approvals(@CurrentPrincipal() p: Principal) { return this.logistics.awaitingApproval(p); }

  @Get('prescriptions') @RequirePermission('prescription', 'read', { clinical: true })
  mine(@CurrentPrincipal() p: Principal) { return this.logistics.forPhysician(p.userId); }

  @Post('prescriptions/:id/reroute') @HttpCode(200) @RequirePermission('prescription', 'create', { clinical: true })
  reroute(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) { return this.logistics.reroute(p, id); }

  @Post('prescriptions/:id/cancel') @HttpCode(200) @RequirePermission('prescription', 'create', { clinical: true })
  cancel(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) { return this.logistics.cancel(p, id); }

  // Not a matrix cell (the matrix gives the Medical Director only governance reads): the service checks the active role, full sign-in strength and that the approver is not the prescriber (IC-13).
  @Post('prescriptions/:id/second-approve') @HttpCode(200) @AuthenticatedOnly()
  secondApprove(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) { return this.logistics.secondApprove(p, id); }
}

/** Pharmacy staff see only orders routed to their own pharmacy (organisation scope, enforced in the database too). */
@Controller('api/v1/pharmacy/prescriptions')
export class PharmacyController {
  constructor(private readonly logistics: LogisticsService) {}

  @Get() @RequirePermission('prescription', 'read', { clinical: true })
  queue(@CurrentPrincipal() p: Principal) { return this.logistics.pharmacyQueue(p); }

  @Post(':id/verify') @HttpCode(200) @RequirePermission('prescription', 'dispense', { clinical: true })
  verify(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) { return this.logistics.verify(p, id); }

  @Post(':id/decline') @HttpCode(200) @RequirePermission('prescription', 'dispense', { clinical: true })
  decline(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) { return this.logistics.decline(p, id, parse(reason, raw).reason); }

  @Post(':id/dispense') @HttpCode(200) @RequirePermission('prescription', 'dispense', { clinical: true })
  dispense(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) { return this.logistics.dispense(p, id); }

  @Post(':id/collect') @HttpCode(200) @RequirePermission('prescription', 'dispense', { clinical: true })
  collect(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) {
    return this.logistics.collect(p, id, parse(z.object({ idChecked: z.boolean() }), raw).idChecked);
  }
}

/** Medicine that comes back to the pharmacy: quarantine, then return to the supplier or destroy. Never restocked. */
@Controller('api/v1/pharmacy/returns')
export class PharmacyReturnsController {
  constructor(private readonly logistics: LogisticsService) {}

  @Get() @RequirePermission('prescription', 'read', { clinical: true })
  list(@CurrentPrincipal() p: Principal) { return this.logistics.returnsList(p); }

  @Post(':id/receive') @HttpCode(200) @RequirePermission('prescription', 'dispense', { clinical: true })
  async receive(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) {
    return this.outcome(await this.logistics.returnReceive(p, id), 'quarantined');
  }

  @Post(':id/resolve') @HttpCode(200) @RequirePermission('prescription', 'dispense', { clinical: true })
  async resolve(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) {
    const b = parse(z.object({ outcome: z.enum(['returned_to_supplier', 'destroyed']), note: z.string().trim().min(3).max(500) }), raw);
    return this.outcome(await this.logistics.returnResolve(p, id, b.outcome, b.note), b.outcome);
  }

  private outcome(res: string, ok: string) {
    if (res === ok) return { state: res };
    if (res === 'not_found') throw new NotFoundException();
    if (res === 'denied') throw new ForbiddenException();
    if (res === 'note_too_short') throw new BadRequestException('controlled medicines need a fuller note (at least 10 characters)');
    throw new ConflictException(res);
  }
}

@Controller('api/v1/operations')
export class OperationsController {
  constructor(private readonly logistics: LogisticsService) {}

  /** No names, addresses, medicines or codes: status and timing only. */
  @Get('deliveries') @RequirePermission('delivery', 'read')
  deliveries(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[]) {
    if (!scopes.includes('any')) throw new ForbiddenException('operations scope required');
    return this.logistics.operationsList(p.userId);
  }

  /** Try a failed delivery again. */
  @Post('deliveries/:id/retry') @HttpCode(200) @RequirePermission('delivery', 'update')
  async retry(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[], @Param('id', ParseUUIDPipe) id: string) {
    return this.recover(p, scopes, id, 'retry');
  }

  /** Give up on delivery and let the member collect from the pharmacy. */
  @Post('deliveries/:id/to-collection') @HttpCode(200) @RequirePermission('delivery', 'update')
  async toCollection(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[], @Param('id', ParseUUIDPipe) id: string) {
    return this.recover(p, scopes, id, 'collection');
  }

  private async recover(p: Principal, scopes: string[], id: string, action: 'retry' | 'collection') {
    if (!scopes.includes('reassign')) throw new ForbiddenException('operations only');
    const r = await this.logistics.recoverDelivery(p, id, action);
    if (r === 'not_found') throw new NotFoundException();
    if (r === 'denied') throw new ForbiddenException();
    if (!['retried', 'collection'].includes(r)) throw new ConflictException(r.replace(/_/g, ' '));
    return { result: r };
  }
}

/** Public by necessity: the courier calls it. Trust comes from the signature over the raw body. */
@Controller('api/v1/webhooks')
export class CourierWebhookController {
  constructor(private readonly logistics: LogisticsService) {}

  @Public() @Post('courier') @HttpCode(200)
  async receive(@Req() req: { rawBody?: Buffer }, @Headers('x-courier-signature') sig: string | undefined, @Query('t') token: string | undefined, @Res({ passthrough: true }) res: Response) {
    const r = await this.logistics.handleCourierWebhook(req.rawBody, sig ?? token);
    res.status(r.status);
    return { received: r.status === 200, outcome: r.outcome };
  }
}
