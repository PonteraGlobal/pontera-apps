import { BadRequestException, Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { FlagsService } from '../flags/flags.service';
import { CurrentPrincipal, RequirePermission } from '../rbac/rbac';
import { Principal } from '../auth/session.service';

@Controller('api/v1/admin')
export class AdminController {
  constructor(private readonly audit: AuditService, private readonly flags: FlagsService) {}

  /** Compliance/DPO (audit:read:any) or system_admin (technical). Returns integrity status only. */
  @Get('audit/verify') @RequirePermission('audit', 'read')
  async verify() {
    const broken = await this.audit.verifyChain();
    return { intact: broken === null, firstBrokenSeq: broken };
  }

  /** AI kill switch: Medical Director or system admin. Takes effect on the next AI call. */
  @Post('ai/kill-switch') @HttpCode(204) @RequirePermission('ai_governance', 'configure')
  async killSwitch(@CurrentPrincipal() p: Principal, @Body() body: unknown) {
    const r = z.object({ on: z.boolean(), reason: z.string().min(5).max(500) }).safeParse(body);
    if (!r.success) throw new BadRequestException('on (boolean) and reason (5+ chars) are required');
    await this.flags.set('ai.kill_switch', r.data.on, { userId: p.userId, role: p.activeRole! }, r.data.reason);
  }
}
