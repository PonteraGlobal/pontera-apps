import { BadRequestException, Body, Controller, HttpCode, Inject, Post, ServiceUnavailableException, HttpException } from '@nestjs/common';
import { z } from 'zod';
import { GEO } from '../common/tokens';
import { CurrentPrincipal, RequirePermission } from '../rbac/rbac';
import { Principal } from '../auth/session.service';
import { AuditService } from '../audit/audit.service';
import { GeoProvider } from './geo';

const recent = new Map<string, number[]>();                   // per-member limit: 10 lookups a minute
const allow = (id: string) => { const now = Date.now(); const a = (recent.get(id) ?? []).filter((t) => now - t < 60_000); if (a.length >= 10) return false; a.push(now); recent.set(id, a); return true; };

@Controller('api/v1/members/me')
export class MemberGeoController {
  constructor(@Inject(GEO) private readonly geo: GeoProvider, private readonly audit: AuditService) {}

  /** The member asks to find their address on a map. The text they typed is sent to the maps provider; nothing else is. */
  @Post('address/lookup') @HttpCode(200) @RequirePermission('member_data', 'update')
  async lookup(@CurrentPrincipal() p: Principal, @Body() raw: unknown) {
    const r = z.object({ query: z.string().trim().min(4).max(200) }).safeParse(raw);
    if (!r.success) throw new BadRequestException('type at least a few words of your address');
    if (!this.geo.live) return { available: false, places: [] };
    if (!allow(p.userId)) throw new HttpException('Too many lookups. Please wait a minute.', 429);
    let places;
    try { places = await this.geo.geocode(r.data.query); } catch { throw new ServiceUnavailableException('Address search is unavailable. You can use your phone location instead.'); }
    await this.audit.record({ actorUserId: p.userId, actorRole: 'member', action: 'member.address_lookup', resourceType: 'member_profile', resourceId: p.userId, outcome: 'success', metadata: { results: places.length, provider: this.geo.name } });
    return { available: true, places };
  }
}
