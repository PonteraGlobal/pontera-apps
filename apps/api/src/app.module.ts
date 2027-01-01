import { DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Env } from './config/env';
import { CHANNELS, COURIER, CRYPTO, DB, ENV, PAYMENTS, SMS, TELEMED, LAB, GEO } from './common/tokens';
import { FieldCrypto } from './common/crypto';
import { Db } from './db/db.service';
import { SmsSender, StubSmsSender } from './auth/sms';
import { AuditService } from './audit/audit.service';
import { FlagsService } from './flags/flags.service';
import { BreakGlassService } from './breakglass/break-glass.service';
import { SessionService } from './auth/session.service';
import { AuthService } from './auth/auth.service';
import { WebauthnService } from './auth/webauthn.service';
import { AuthController } from './auth/auth.controller';
import { AdminController } from './admin/admin.controller';
import { HealthController } from './health/health.controller';
import { AuthGuard, PermissionsGuard } from './rbac/rbac';
import { MembersController } from './members/members.controller';
import { IntakeController } from './clinical/intake.controller';
import { QueueController } from './clinical/queue.controller';
import { ChannelSender, SmsChannel } from './notify/channels';
import { NotificationService } from './notify/notification.service';
import { OutboxWorker } from './workers/outbox.worker';
import { EscalationWorker } from './workers/escalation.worker';
import { Scheduler } from './workers/scheduler';
import { ExpiryWorker } from './workers/expiry.worker';
import { ReminderWorker } from './workers/reminder.worker';
import { MockProvider, PaymentProvider, PaystackProvider } from './payments/provider';
import { PaymentsService } from './payments/payments.service';
import { PaymentsController, WebhooksController } from './payments/payments.controller';
import { CourierProvider, MockCourier, SendboxCourier } from './logistics/courier';
import { LogisticsService } from './logistics/logistics.service';
import { CourierWebhookController, MemberLogisticsController, OperationsController, PharmacyController, PharmacyReturnsController, PrescribingController } from './logistics/logistics.controller';
import { DailyTelemedicine, MockTelemedicine, TelemedicineProvider } from './telemedicine/telemedicine';
import { TelemedicineService } from './telemedicine/telemedicine.service';
import { MemberTelemedicineController, PhysicianTelemedicineController, TelemedicineWebhookController } from './telemedicine/telemedicine.controller';
import { GeoProvider, MapboxGeo, NullGeo } from './geo/geo';
import { MemberGeoController } from './geo/geo.controller';
import { MockLab, LabProvider } from './labs/lab';
import { LabService } from './labs/lab.service';
import { DutyController } from './duty/duty.controller';
import { EnrolmentService } from './enrolment/enrolment.service';
import { AgentOnboardingController, CaptureController, DependantsController, GroupAdminController, MemberConsentController, MemberGroupController } from './enrolment/enrolment.controller';
import { LabWebhookController, MemberLabController, PhysicianLabController } from './labs/lab.controller';
import { WaitingController } from './clinical/waiting.controller';
import { LicenceController, LicenceService } from './clinical/licence.controller';
import { MemberQueueController, TriageController } from './clinical/triage.controller';
import { NetworkService } from './network/network.service';
import { DispensingPolicyService } from './network/dispensing-policy.service';
import { DispensingPolicyController, MemberPharmacyController, NetworkController } from './network/network.controller';

function telemedicineFor(env: Env): TelemedicineProvider {
  return env.TELEMEDICINE_PROVIDER === 'daily' ? new DailyTelemedicine(env.DAILY_API_KEY!, env.DAILY_WEBHOOK_SECRET) : new MockTelemedicine(env.TELEMEDICINE_MOCK_SECRET);
}

function paymentProviderFor(env: Env): PaymentProvider {
  return env.PAYMENTS_PROVIDER === 'paystack' ? new PaystackProvider(env.PAYSTACK_SECRET_KEY!, undefined, env.WEB_ORIGIN) : new MockProvider(env.PAYMENTS_MOCK_SECRET, env.WEB_ORIGIN);
}

function makeCourier(env: Env): CourierProvider {
  if (env.COURIER_PROVIDER !== 'sendbox') return new MockCourier(env.COURIER_MOCK_SECRET);
  const base = env.SENDBOX_MODE === 'live' ? env.SENDBOX_LIVE_URL : env.SENDBOX_SANDBOX_URL;
  return new SendboxCourier({ token: env.SENDBOX_ACCESS_TOKEN!, baseUrl: base, webhookToken: env.COURIER_WEBHOOK_TOKEN!, contactPhone: env.SENDBOX_CONTACT_PHONE,
    callbackUrl: `${env.PUBLIC_API_URL!.replace(/\/$/, '')}/api/v1/webhooks/courier?t=${encodeURIComponent(env.COURIER_WEBHOOK_TOKEN!)}` });
}

@Module({})
export class AppModule {
  /** Dependencies are injected so tests and environments can supply their own (DB, SMS sender). */
  static register(opts: { env: Env; sms?: SmsSender; db?: Db; channels?: ChannelSender[]; payments?: PaymentProvider; courier?: CourierProvider; telemedicine?: TelemedicineProvider; lab?: LabProvider; geo?: GeoProvider }): DynamicModule {
    const sms = opts.sms ?? new StubSmsSender();
    return {
      module: AppModule,
      controllers: [AuthController, AdminController, HealthController, MembersController, IntakeController, QueueController, PaymentsController, WebhooksController, NetworkController, MemberPharmacyController, DispensingPolicyController,
        MemberLogisticsController, PrescribingController, PharmacyController, PharmacyReturnsController, OperationsController, CourierWebhookController,
        MemberTelemedicineController, PhysicianTelemedicineController, TelemedicineWebhookController, WaitingController,
        PhysicianLabController, MemberLabController, LabWebhookController, MemberGeoController,
        LicenceController, TriageController, MemberQueueController,
        DutyController, MemberConsentController, DependantsController, AgentOnboardingController, CaptureController, MemberGroupController, GroupAdminController],
      providers: [
        { provide: ENV, useValue: opts.env },
        { provide: DB, useValue: opts.db ?? new Db(opts.env.DATABASE_URL) },
        { provide: CRYPTO, useValue: new FieldCrypto(opts.env.FIELD_ENCRYPTION_KEYS) },
        { provide: SMS, useValue: sms },
        { provide: CHANNELS, useValue: opts.channels ?? [new SmsChannel(sms)] },
        { provide: PAYMENTS, useValue: opts.payments ?? paymentProviderFor(opts.env) },
        { provide: COURIER, useValue: opts.courier ?? makeCourier(opts.env) },
        { provide: TELEMED, useValue: opts.telemedicine ?? telemedicineFor(opts.env) },
        { provide: GEO, useValue: opts.geo ?? (opts.env.GEO_PROVIDER === 'mapbox' ? new MapboxGeo(opts.env.MAPBOX_PUBLIC_TOKEN!) : new NullGeo()) },
        { provide: LAB, useValue: opts.lab ?? new MockLab(opts.env.LAB_MOCK_SECRET) },
        LogisticsService, TelemedicineService, LabService, EnrolmentService, LicenceService,
        PaymentsService, NetworkService, DispensingPolicyService,
        NotificationService, OutboxWorker, EscalationWorker, ExpiryWorker, ReminderWorker, Scheduler,
        AuditService, FlagsService, BreakGlassService, SessionService, AuthService, WebauthnService,
        // Order matters: authenticate first, then authorise. Both are global (deny by default).
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: PermissionsGuard },
      ],
      exports: [DB, ExpiryWorker, ReminderWorker, LogisticsService, NetworkService, DispensingPolicyService, NotificationService, OutboxWorker, EscalationWorker, Scheduler, AuditService, FlagsService, BreakGlassService, SessionService, AuthService],
    };
  }
}
