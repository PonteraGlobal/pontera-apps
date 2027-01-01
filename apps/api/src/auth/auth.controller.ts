import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { z } from 'zod';
import { isRole, Role } from '@pontera/shared';
import { BadRequestException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { WebauthnService } from './webauthn.service';
import { AuthenticatedOnly, CurrentPrincipal, Public } from '../rbac/rbac';
import { Principal } from './session.service';

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (!r.success) throw new BadRequestException(r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  return r.data;
}

@Controller('api/v1/auth')
export class AuthController {
  constructor(private readonly auth: AuthService, private readonly webauthn: WebauthnService) {}

  @Public() @Post('otp/request') @HttpCode(202)
  async requestOtp(@Body() body: unknown) {
    await this.auth.requestOtp(parse(z.object({ phone: z.string().max(20) }), body).phone);
    return { status: 'sent_if_valid' }; // identical for known and unknown numbers
  }

  @Public() @Post('otp/verify') @HttpCode(200)
  verifyOtp(@Body() body: unknown) {
    const b = parse(z.object({ phone: z.string().max(20), code: z.string().length(6), deviceFingerprint: z.string().max(256).optional() }), body);
    return this.auth.verifyOtp(b.phone, b.code, b.deviceFingerprint);
  }

  @AuthenticatedOnly() @Post('pin/set') @HttpCode(204)
  async setPin(@CurrentPrincipal() p: Principal, @Body() body: unknown) {
    await this.auth.setPin(p, parse(z.object({ pin: z.string() }), body).pin);
  }

  @AuthenticatedOnly() @Post('pin/verify') @HttpCode(204)
  async verifyPin(@CurrentPrincipal() p: Principal, @Body() body: unknown) {
    await this.auth.verifyPinFactor(p, parse(z.object({ pin: z.string() }), body).pin);
  }

  @AuthenticatedOnly() @Post('mfa/enrol') @HttpCode(200)
  enrolMfa(@CurrentPrincipal() p: Principal) { return this.auth.enrolTotp(p); }

  @AuthenticatedOnly() @Post('mfa/verify') @HttpCode(204)
  async verifyMfa(@CurrentPrincipal() p: Principal, @Body() body: unknown) {
    await this.auth.verifyTotpFactor(p, parse(z.object({ code: z.string().length(6) }), body).code);
  }

  // Security key (WebAuthn) for system administrators. The browser library builds and reads the JSON; the service checks every byte.
  @AuthenticatedOnly() @Get('webauthn/status')
  webauthnStatus(@CurrentPrincipal() p: Principal) { return this.webauthn.status(p); }

  @AuthenticatedOnly() @Post('webauthn/register/options') @HttpCode(200)
  webauthnRegisterOptions(@CurrentPrincipal() p: Principal) { return this.webauthn.registerOptions(p); }

  @AuthenticatedOnly() @Post('webauthn/register/verify') @HttpCode(200)
  webauthnRegisterVerify(@CurrentPrincipal() p: Principal, @Body() body: unknown) {
    const b = parse(z.object({ response: z.object({ id: z.string(), rawId: z.string(), type: z.literal('public-key'), response: z.object({ transports: z.array(z.string()).optional() }).passthrough() }).passthrough(), label: z.string().max(60).optional() }), body);
    return this.webauthn.registerVerify(p, b.response as never, b.label);
  }

  @AuthenticatedOnly() @Post('webauthn/login/options') @HttpCode(200)
  webauthnLoginOptions(@CurrentPrincipal() p: Principal) { return this.webauthn.loginOptions(p); }

  @AuthenticatedOnly() @Post('webauthn/login/verify') @HttpCode(200)
  webauthnLoginVerify(@CurrentPrincipal() p: Principal, @Body() body: unknown) {
    const b = parse(z.object({ response: z.object({ id: z.string(), rawId: z.string(), type: z.literal('public-key'), response: z.object({}).passthrough() }).passthrough() }), body);
    return this.webauthn.loginVerify(p, b.response as never);
  }

  @AuthenticatedOnly() @Post('device/bind') @HttpCode(200)
  async bindDevice(@CurrentPrincipal() p: Principal, @Body() body: unknown) {
    const b = parse(z.object({ fingerprint: z.string().min(8).max(256), label: z.string().max(80).optional() }), body);
    return { deviceId: await this.auth.bindDevice(p, b.fingerprint, b.label) };
  }

  @AuthenticatedOnly() @Post('role/switch') @HttpCode(204)
  async switchRole(@CurrentPrincipal() p: Principal, @Body() body: unknown) {
    const role = parse(z.object({ role: z.string().refine(isRole) }), body).role as Role;
    await this.auth.switchRole(p, role);
  }

  @AuthenticatedOnly() @Post('logout') @HttpCode(204)
  async logout(@CurrentPrincipal() p: Principal) { await this.auth.logout(p); }
}
