import pino from 'pino';
import { redactPhi, redactString } from './redact';

/**
 * Structured JSON logger. Objects pass through redactPhi (keys + value patterns) and the message
 * string is scrubbed too, because identifiers leak through interpolated messages.
 */
export function createLogger(level = process.env.LOG_LEVEL ?? 'info', destination?: pino.DestinationStream) {
  return pino(
    {
      level,
      base: { service: 'pontera-api' },
      formatters: { log: (obj) => redactPhi(obj) as Record<string, unknown> },
      hooks: {
        logMethod(args, method) {
          const scrubbed = args.map((a) => (typeof a === 'string' ? redactString(a) : a)) as unknown as Parameters<typeof method>;
          method.apply(this, scrubbed);
        },
      },
    },
    destination,
  );
}
export type Logger = ReturnType<typeof createLogger>;
