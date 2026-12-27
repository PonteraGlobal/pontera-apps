import { BadRequestException, Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentPrincipal, Public, RequirePermission } from '../rbac/rbac';
import { Principal } from '../auth/session.service';
import { TelemedicineService } from './telemedicine.service';

const parse = <T,>(schema: z.ZodType<T>, raw: unknown): T => {
  const r = schema.safeParse(raw);
  if (!r.success) throw new BadRequestException(r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return r.data;
};

@Controller('api/v1/members/me')
export class MemberTelemedicineController {
  constructor(private readonly tele: TelemedicineService) {}

  @Get('consultations') @RequirePermission('member_data', 'read')
  open(@CurrentPrincipal() p: Principal) { return this.tele.openForMember(p.userId); }

  @Post('consultations/:id/join') @HttpCode(200) @RequirePermission('member_data', 'read')
  join(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) { return this.tele.joinLink(p, 'member', id); }
}

@Controller('api/v1/clinical/consultations')
export class PhysicianTelemedicineController {
  constructor(private readonly tele: TelemedicineService) {}

  @Post(':id/session') @HttpCode(200) @RequirePermission('prescription', 'create', { clinical: true })
  open(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) {
    const b = parse(z.object({ mode: z.enum(['video', 'voice']).default('video') }), raw ?? {});
    return this.tele.openSession(p, id, b.mode);
  }

  @Post(':id/join') @HttpCode(200) @RequirePermission('prescription', 'create', { clinical: true })
  join(@CurrentPrincipal() p: Principal, @Param('id', ParseUUIDPipe) id: string) { return this.tele.joinLink(p, 'physician', id); }
}

/** Public by necessity: the vendor calls it. Trust comes from the signature over the raw body. */
@Controller('api/v1/webhooks')
export class TelemedicineWebhookController {
  constructor(private readonly tele: TelemedicineService) {}

  @Public() @Post('telemedicine') @HttpCode(200)
  async receive(@Req() req: { rawBody?: Buffer }, @Headers() headers: Record<string, string | undefined>, @Res({ passthrough: true }) res: Response) {
    const r = await this.tele.handleWebhook(req.rawBody, headers['x-telemed-signature'] ?? headers['x-webhook-signature'], headers['x-webhook-timestamp']);
    res.status(r.status);
    return { outcome: r.outcome };
  }
}
