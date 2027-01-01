import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { loadEnv } from './config/env';
import { createLogger } from './common/logger';
import { DevConsoleSmsSender } from './auth/sms';
import { AllowlistSms, SmsSender } from './auth/sms';
import { SendchampSms } from './auth/sendchamp';
import { JSON_BODY_LIMIT } from './common/limits';
import { Scheduler } from './workers/scheduler';

async function bootstrap() {
  const env = loadEnv();          // fails fast, naming variables but never printing values
  const log = createLogger();
  const realSms = env.SMS_PROVIDER === 'sendchamp' ? new SendchampSms(env.SENDCHAMP_API_KEY!, env.SENDCHAMP_SENDER_ID, env.SENDCHAMP_BASE_URL, env.SENDCHAMP_ROUTE) : undefined;
  const allow = (env.SMS_REAL_ALLOWLIST ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const dev = env.NODE_ENV === 'development';
  // real provider: in development only allowlisted phones get a real text; no provider: console in development, stub otherwise (refused in production by env.ts)
  const sms: SmsSender | undefined = realSms ? (dev ? new AllowlistSms(realSms, allow) : realSms) : dev ? new DevConsoleSmsSender() : undefined;
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register({ env, sms }), { logger: false, rawBody: true });  // rawBody: webhook signatures are checked over the exact bytes
  app.useBodyParser('json', { limit: JSON_BODY_LIMIT });
  app.enableCors({ origin: env.WEB_ORIGIN, methods: ['GET', 'POST', 'PUT'], allowedHeaders: ['Authorization', 'Content-Type', 'X-Correlation-Id'] });
  app.enableShutdownHooks();
  if (env.WORKERS_ENABLED) app.get(Scheduler).start();
  await app.listen(env.PORT, '127.0.0.1');
  log.info({ port: env.PORT }, 'pontera-api started');
}
bootstrap().catch((e) => { console.error(e instanceof Error ? e.message : 'startup failed'); process.exit(1); });
