import { BadRequestException, Body, Controller, HttpCode, Inject, Post, ServiceUnavailableException, HttpException } from '@nestjs/common';
import { z } from 'zod';
import { NG_STATES } from '@pontera/shared';
import { GEO } from '../common/tokens';
import { CurrentPrincipal, RequirePermission } from '../rbac/rbac';
import { Principal } from '../auth/session.service';
import { AuditService } from '../audit/audit.service';
import { GeoProvider, Place } from './geo';

const recent = new Map<string, number[]>();                   // per-member limit: 10 lookups a minute
const allow = (id: string) => { const now = Date.now(); const a = (recent.get(id) ?? []).filter((t) => now - t < 60_000); if (a.length >= 10) return false; a.push(now); recent.set(id, a); return true; };

@Controller('api/v1/members/me')
export class MemberGeoController {
  constructor(@Inject(GEO) private readonly geo: GeoProvider, private readonly audit: AuditService) {}

  /** The member asks to find their address on a map. The text they typed is sent to the maps provider; nothing else is. */
  @Post('address/lookup') @HttpCode(200) @RequirePermission('member_data', 'update')
  async lookup(@CurrentPrincipal() p: Principal, @Body() raw: unknown) {
    const r = z.object({ query: z.string().trim().min(3).max(200), state: z.string().trim().max(40).optional(), town: z.string().trim().max(80).optional() }).safeParse(raw);
    if (!r.success) throw new BadRequestException('type at least a few words of your address');
    if (!this.geo.live) return { available: false, places: [] };
    if (!allow(p.userId)) throw new HttpException('Too many lookups. Please wait a minute.', 429);
    // Search the WHOLE of Nigeria. The state and town the member chose are added to the words they typed and used to bias the ranking,
    // so "Osogbo" finds Osogbo in Osun, not a street of the same name elsewhere.
    const st = NG_STATES.find((x) => x.name === r.data.state);
    const text = [r.data.query, r.data.town && !r.data.query.toLowerCase().includes(r.data.town.toLowerCase()) ? r.data.town : null, st?.name, 'Nigeria'].filter(Boolean).join(', ');
    const near = st ? { lat: st.lat, lon: st.lon } : undefined;
    const inState = (list: Place[]) => (st ? list.filter((x) => x.label.toLowerCase().includes(st.name.toLowerCase())) : list);
    let places: Place[];
    try {
      places = inState(await this.geo.geocode(text, { proximity: near }));
      if (st && r.data.town) {
        // Streets outside the big cities are often missing from the map, so always offer the town itself as a last choice, clearly marked approximate.
        const where = [r.data.town, st.name, 'Nigeria'].join(', ');
        const town = inState(await this.geo.geocode(where, { proximity: near })).slice(0, 1).map((x) => ({ ...x, label: `${x.label} (town centre: approximate)`, approximate: true }));
        places = [...places, ...town.filter((t) => !places.some((q) => q.lat === t.lat && q.lon === t.lon))];
      }
    } catch { throw new ServiceUnavailableException('Address search is unavailable. You can use your phone location instead.'); }
    await this.audit.record({ actorUserId: p.userId, actorRole: 'member', action: 'member.address_lookup', resourceType: 'member_profile', resourceId: p.userId, outcome: 'success', metadata: { results: places.length, provider: this.geo.name } });
    return { available: true, places };
  }
}
