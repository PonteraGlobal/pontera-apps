import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, HttpException, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentPrincipal, GrantedScopes, RequirePermission } from '../rbac/rbac';
import { Principal } from '../auth/session.service';
import { CONSENT_COPY, CONSENT_PURPOSES, CONSENT_WORDING_VERSION, LIMITS, isPurpose } from './consent';
import { DependantInput, EnrolmentService } from './enrolment.service';

const only = (scopes: string[], want: string, msg: string) => { if (!scopes.includes(want)) throw new ForbiddenException(msg); };

/** The member's own consent centre. Wording is a placeholder (F-85). */
@Controller('api/v1/members/me')
export class MemberConsentController {
  constructor(private readonly svc: EnrolmentService) {}

  @Get('consents') @RequirePermission('consent', 'read')
  async list(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[]) {
    only(s, 'own', 'members only');
    const state = await this.svc.consentState(p);
    return { wordingVersion: CONSENT_WORDING_VERSION, wordingStatus: 'placeholder, not approved', items: CONSENT_PURPOSES.map((k) => ({ purpose: k, ...CONSENT_COPY[k], ...state[k] })) };
  }

  @Put('consents/:purpose') @HttpCode(204) @RequirePermission('consent', 'update')
  async set(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[], @Param('purpose') purpose: string, @Body() raw: unknown) {
    only(s, 'own', 'members only');
    const b = z.object({ granted: z.boolean() }).safeParse(raw);
    if (!isPurpose(purpose) || !b.success) throw new BadRequestException('unknown purpose, or granted (true/false) is missing');
    await this.svc.setConsent(p, purpose, b.data.granted);
  }
}

/** A member's dependants: people with no login of their own, managed by the member. Cover and care for them are NOT wired yet (F-84). */
@Controller('api/v1/members/me/dependants')
export class DependantsController {
  constructor(private readonly svc: EnrolmentService) {}

  @Get() @RequirePermission('member_data', 'read')
  async list(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[]) {
    only(s, 'own', 'members only');
    return { limit: LIMITS.maxDependants, ageOfMajority: LIMITS.ageOfMajority, rules: 'placeholder', items: await this.svc.listDependants(p) };
  }

  @Post() @RequirePermission('member_data', 'update')
  async add(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[], @Body() raw: unknown) {
    only(s, 'own', 'members only');
    const r = DependantInput.extend({ guardianConsent: z.literal(true) }).safeParse(raw);
    if (!r.success) throw new BadRequestException('name, date of birth (YYYY-MM-DD), relationship and guardianConsent=true are required');
    return { id: await this.svc.addDependant(p, r.data) };
  }

  @Delete(':id') @HttpCode(204) @RequirePermission('member_data', 'update')
  async remove(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[], @Param('id', ParseUUIDPipe) id: string) {
    only(s, 'own', 'members only');
    if (!(await this.svc.removeDependant(p, id))) throw new NotFoundException();
  }
}

/** Becoming an agent: a member applies, a supervisor decides. */
@Controller('api/v1/enrolment')
export class AgentOnboardingController {
  constructor(private readonly svc: EnrolmentService) {}

  @Post('agent-applications') @RequirePermission('member_data', 'update')
  async apply(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[], @Body() raw: unknown) {
    only(s, 'own', 'members only');
    const r = z.object({ area: z.string().trim().min(2).max(120) }).safeParse(raw);
    if (!r.success) throw new BadRequestException('area (where you will work) is required');
    const res = await this.svc.apply(p, r.data.area);
    if (res !== 'applied') throw new HttpException({ message: res.replace(/_/g, ' ') }, 409);
    return { status: 'applied' };
  }

  @Get('me/agent') @RequirePermission('member_data', 'read')
  async mine(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[]) { only(s, 'own', 'members only'); return this.svc.myAgentStatus(p); }

  @Get('agent-applications') @RequirePermission('member_data', 'approve')
  async queue(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[], @Query('status') status = 'applied') {
    only(s, 'agent_onboarding', 'agent supervisors only');
    if (!['applied', 'active', 'rejected', 'suspended'].includes(status)) throw new BadRequestException('unknown status');
    return { items: await this.svc.applications(p, status) };
  }

  @Post('agent-applications/:userId/decision') @HttpCode(200) @RequirePermission('member_data', 'approve')
  async decide(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[], @Param('userId', ParseUUIDPipe) userId: string, @Body() raw: unknown) {
    only(s, 'agent_onboarding', 'agent supervisors only');
    const r = z.object({ decision: z.enum(['approve', 'reject', 'suspend']), note: z.string().trim().min(3).max(500) }).safeParse(raw);
    if (!r.success) throw new BadRequestException('decision (approve, reject or suspend) and a note are required');
    const res = await this.svc.decide(p, userId, r.data.decision, r.data.note);
    if (res === 'not_found') throw new NotFoundException();
    if (!['active', 'rejected', 'suspended'].includes(res)) throw new HttpException({ message: res.replace(/_/g, ' ') }, 409);
    return { status: res };
  }
}

/** Enrolment agents capture members and dependants, possibly offline; the phone syncs in batches. */
@Controller('api/v1/enrolment')
export class CaptureController {
  constructor(private readonly svc: EnrolmentService) {}

  /** The wording an agent must show or read out. The same version has to come back with each captured consent. */
  @Get('wording') @RequirePermission('consent', 'create')
  wording(@GrantedScopes() s: string[]) {
    only(s, 'own_batch', 'enrolment agents only');
    return { version: CONSENT_WORDING_VERSION, status: 'placeholder, not approved', items: CONSENT_PURPOSES.filter((k) => k !== 'group_status_sharing').map((k) => ({ purpose: k, ...CONSENT_COPY[k] })) };
  }

  @Post('batch') @HttpCode(200) @RequirePermission('member_data', 'create')
  async batch(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[], @Body() raw: unknown) {
    only(s, 'own_batch', 'enrolment agents only');
    const items = (raw as { items?: unknown })?.items;
    if (!Array.isArray(items) || items.length < 1 || items.length > LIMITS.maxBatch) throw new BadRequestException(`items: between 1 and ${LIMITS.maxBatch} records`);
    const r = await this.svc.enrolBatch(p, items);
    if (r.limited) throw new HttpException({ message: 'Too many records this hour. Please try again later.' }, 429);
    return { results: r.results };
  }

  @Get('batch') @RequirePermission('member_data', 'read')
  async mine(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[]) {
    only(s, 'own_batch', 'enrolment agents only');
    return { items: await this.svc.myBatch(p) };
  }
}

/** The member's side of groups: see invitations to their own phone, accept or decline, leave. */
@Controller('api/v1/members/me')
export class MemberGroupController {
  constructor(private readonly svc: EnrolmentService) {}

  @Get('group-invitations') @RequirePermission('member_data', 'read')
  async list(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[]) { only(s, 'own', 'members only'); return { items: await this.svc.myInvitations(p) }; }

  @Post('group-invitations/:id/accept') @HttpCode(200) @RequirePermission('member_data', 'update')
  async accept(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[], @Param('id', ParseUUIDPipe) id: string) {
    only(s, 'own', 'members only');
    if ((await this.svc.respond(p, id, true)) !== 'active') throw new NotFoundException();
    return { status: 'active' };
  }

  @Post('group-invitations/:id/decline') @HttpCode(200) @RequirePermission('member_data', 'update')
  async decline(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[], @Param('id', ParseUUIDPipe) id: string) {
    only(s, 'own', 'members only');
    if ((await this.svc.respond(p, id, false)) !== 'declined') throw new NotFoundException();
    return { status: 'declined' };
  }

  @Post('group-memberships/:id/leave') @HttpCode(204) @RequirePermission('member_data', 'update')
  async leave(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[], @Param('id', ParseUUIDPipe) id: string) {
    only(s, 'own', 'members only');
    if (!(await this.svc.leave(p, id))) throw new NotFoundException();
  }
}

/** Group administrators: payment status only, never clinical data, and only for people who accepted. */
@Controller('api/v1/groups')
export class GroupAdminController {
  constructor(private readonly svc: EnrolmentService) {}

  /** Any member can start a group (placeholder rule, F-86); starting one adds the group administrator role to their account. */
  @Post() @RequirePermission('member_data', 'update')
  async create(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[], @Body() raw: unknown) {
    only(s, 'own', 'members only');
    const r = z.object({ name: z.string().trim().min(2).max(80) }).safeParse(raw);
    if (!r.success) throw new BadRequestException('group name is required');
    const id = await this.svc.createGroup(p, r.data.name);
    if (!id) throw new HttpException({ message: 'You already run the maximum number of groups.' }, 409);
    return { id };
  }

  @Get() @RequirePermission('member_data', 'read')
  async mine(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[]) { only(s, 'masked_group', 'group administrators only'); return { items: await this.svc.myGroups(p) }; }

  @Post(':id/invitations') @RequirePermission('member_data', 'create')
  async invite(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[], @Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) {
    only(s, 'masked_group', 'group administrators only');
    const r = z.object({ phone: z.string().max(30), label: z.string().trim().min(1).max(60) }).safeParse(raw);
    if (!r.success) throw new BadRequestException('phone and a label are required');
    const res = await this.svc.invite(p, id, r.data.phone, r.data.label);
    if (res === 'not_found' || res === 'denied') throw new NotFoundException();
    if (res !== 'invited') throw new HttpException({ message: res.replace(/_/g, ' ') }, 409);
    return { status: 'invited' };
  }

  @Get(':id/roster') @RequirePermission('member_data', 'read')
  async roster(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[], @Param('id', ParseUUIDPipe) id: string) {
    only(s, 'masked_group', 'group administrators only');
    return { items: await this.svc.roster(p, id) };
  }

  @Delete('members/:membershipId') @HttpCode(204) @RequirePermission('member_data', 'update')
  async remove(@CurrentPrincipal() p: Principal, @GrantedScopes() s: string[], @Param('membershipId', ParseUUIDPipe) mid: string) {
    only(s, 'masked_group', 'group administrators only');
    if (!(await this.svc.removeMember(p, mid))) throw new NotFoundException();
  }
}
