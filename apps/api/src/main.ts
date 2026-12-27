import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { loadEnv } from './config/env';
import { createLogger } from './common/logger';
import { DevConsoleSmsSender } from './auth/sms';
import { SendchampSms } from './auth/sendchamp';
import { Scheduler } from './workers/scheduler';

async function bootstrap() {
  const env = loadEnv();          // fails fast, naming variables but never printing values
  const log = createLogger();
  const sms = env.SMS_PROVIDER === 'sendchamp' ? new SendchampSms(env.SENDCHAMP_API_KEY!, env.SENDCHAMP_SENDER_ID, env.SENDCHAMP_BASE_URL, env.SENDCHAMP_ROUTE)
    : env.NODE_ENV === 'development' ? new DevConsoleSmsSender() : undefined; // undefined => stub, refused in production by env.ts
  const app = await NestFactory.create(AppModule.register({ env, sms }), { logger: false, rawBody: true });  // rawBody: webhook signatures are checked over the exact bytes
  app.enableCors({ origin: env.WEB_ORIGIN, methods: ['GET', 'POST', 'PUT'], allowedHeaders: ['Authorization', 'Content-Type', 'X-Correlation-Id'] });
  app.enableShutdownHooks();
  if (env.WORKERS_ENABLED) app.get(Scheduler).start();
  await app.listen(env.PORT, '127.0.0.1');
  log.info({ port: env.PORT }, 'pontera-api started');
}
bootstrap().catch((e) => { console.error(e instanceof Error ? e.message : 'startup failed'); process.exit(1); });
