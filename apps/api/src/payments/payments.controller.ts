import { BadRequestException, Body, Controller, ForbiddenException, Get, Headers, HttpCode, Inject, NotFoundException, Param, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { ENV, PAYMENTS } from '../common/tokens';
import { Env } from '../config/env';
import { sha256Hex } from '../common/crypto';
import { CurrentPrincipal, GrantedScopes, Public, RequirePermission } from '../rbac/rbac';
import { Principal } from '../auth/session.service';
import { PaymentsService } from './payments.service';
import { MockProvider, PaymentProvider } from './provider';

@Controller('api/v1')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService, @Inject(ENV) private readonly env: Env, @Inject(PAYMENTS) private readonly provider: PaymentProvider) {}

  @Get('plans') @RequirePermission('member_data', 'read')
  plans() { return this.payments.listPlans(); }

  // Matrix note (IC-09): the SDS grants members no ledger:create, so starting a contribution rides member_data:update:own.
  @Post('payments') @HttpCode(201) @RequirePermission('member_data', 'update')
  initiate(@CurrentPrincipal() p: Principal, @Body() raw: unknown) {
    const parsed = z.object({ planCode: z.string().min(1).max(64), amountKobo: z.number().int().positive().optional() }).safeParse(raw);
    if (!parsed.success) throw new BadRequestException('planCode is required; amountKobo (if given) must be a whole number of kobo');
    return this.payments.initiate(p.userId, parsed.data.planCode, parsed.data.amountKobo);
  }

  /** Called when the member returns from the payment page. The provider is asked; the browser's word is never taken. */
  @Post('payments/:reference/confirm') @HttpCode(200) @RequirePermission('member_data', 'update')
  confirm(@Param('reference') reference: string, @CurrentPrincipal() p: Principal) {
    if (!/^PNT-[A-F0-9]{24}$/.test(reference)) throw new BadRequestException('bad reference');
    return this.payments.confirmReturn(p.userId, reference);
  }

  @Get('members/me/wallet') @RequirePermission('ledger', 'read')
  wallet(@CurrentPrincipal() p: Principal) { return this.payments.wallet(p.userId); }

  @Get('finance/payments/held') @RequirePermission('ledger', 'read')
  held(@CurrentPrincipal() p: Principal, @GrantedScopes() scopes: string[]) {
    // ledger:read is also granted to members (own) and others (masked): only the 'any' scope may see the review queue.
    if (!scopes.includes('any')) throw new ForbiddenException('finance scope required');
    return this.payments.held(p.userId);
  }

  /**
   * DEVELOPMENT ONLY. Stands in for the customer paying on the provider's page: builds a success event for the member's
   * own intent and runs it through the same signed webhook handler. 404 unless the mock provider is active and not production.
   */
  @Post('payments/:reference/mock-complete') @HttpCode(200) @RequirePermission('member_data', 'update')
  async mockComplete(@Param('reference') reference: string, @CurrentPrincipal() p: Principal) {
    if (!(this.provider instanceof MockProvider) || this.env.NODE_ENV === 'production') throw new NotFoundException();
    const intent = await this.payments.ownIntent(p.userId, reference);
    if (!intent) throw new NotFoundException();
    const body = Buffer.from(JSON.stringify({
      event: 'charge.success',
      data: { id: `mock-${sha256Hex(reference).slice(0, 12)}`, reference, amount: intent.amountKobo, currency: intent.currency },
    }));
    return this.payments.handleWebhook(body, this.provider.sign(body));
  }
}

/** Public by necessity: the provider calls it. Trust comes from the signature over the raw body, nothing else. */
@Controller('api/v1/webhooks')
export class WebhooksController {
  constructor(private readonly payments: PaymentsService) {}

  @Public() @Post('payments') @HttpCode(200)
  async receive(@Req() req: { rawBody?: Buffer }, @Headers('x-paystack-signature') sig: string | undefined, @Res({ passthrough: true }) res: Response) {
    const r = await this.payments.handleWebhook(req.rawBody, sig);
    res.status(r.status);
    return { received: r.status === 200, outcome: r.outcome };
  }
}
