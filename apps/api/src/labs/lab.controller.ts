import { BadRequestException, Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Req, Res, ForbiddenException } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentPrincipal, Public, RequirePermission } from '../rbac/rbac';
import { Principal } from '../auth/session.service';
import { LabService } from './lab.service';

const parse = <T,>(schema: z.ZodType<T>, raw: unknown): T => {
  const r = schema.safeParse(raw);
  if (!r.success) throw new BadRequestException(r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return r.data;
};
const physicianOnly = (p: Principal) => { if (p.activeRole !== 'physician') throw new ForbiddenException('physicians only'); };

@Controller('api/v1/clinical')
export class PhysicianLabController {
  constructor(private readonly labs: LabService) {}

  @Get('lab-catalogue') @RequirePermission('prescription', 'read', { clinical: true })
  catalogue(@CurrentPrincipal() p: Principal) { physicianOnly(p); return this.labs.catalogue(p.userId); }

  @Post('consultations/:id/lab-orders') @HttpCode(201) @RequirePermission('prescription', 'create', { clinical: true })
  order(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) {
    physicianOnly(p);
    return this.labs.order(p, id, parse(z.object({ tests: z.array(z.string().regex(/^[A-Z0-9_]{2,40}$/)).min(1).max(10) }), raw).tests);
  }

  @Get('lab-orders') @RequirePermission('prescription', 'read', { clinical: true })
  list(@CurrentPrincipal() p: Principal) { physicianOnly(p); return this.labs.list(p.userId); }

  @Get('lab-orders/:id') @RequirePermission('prescription', 'read', { clinical: true })
  detail(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) { physicianOnly(p); return this.labs.detail(p, id); }

  @Post('lab-orders/:id/release') @HttpCode(200) @RequirePermission('prescription', 'create', { clinical: true })
  release(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) { physicianOnly(p); return this.labs.release(p, id); }

  /** DEVELOPMENT ONLY (mock lab). */
  @Post('lab-orders/:id/mock-result') @HttpCode(200) @RequirePermission('prescription', 'create', { clinical: true })
  mock(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) {
    physicianOnly(p);
    return this.labs.mockResult(p, id, parse(z.object({ critical: z.boolean().optional() }), raw ?? {}).critical === true);
  }
}

@Controller('api/v1/members/me')
export class MemberLabController {
  constructor(private readonly labs: LabService) {}
  @Get('lab-results') @RequirePermission('member_data', 'read')
  mine(@CurrentPrincipal() p: Principal) { return this.labs.forMember(p.userId); }
}

/** Public by necessity: the lab calls it. Trust comes from the signature over the raw body. */
@Controller('api/v1/webhooks')
export class LabWebhookController {
  constructor(private readonly labs: LabService) {}
  @Public() @Post('lab') @HttpCode(200)
  async receive(@Req() req: { rawBody?: Buffer }, @Headers('x-lab-signature') sig: string | undefined, @Res({ passthrough: true }) res: Response) {
    const r = await this.labs.handleWebhook(req.rawBody, sig);
    res.status(r.status);
    return { outcome: r.outcome };
  }
}
