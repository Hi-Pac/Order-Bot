import pino from 'pino';
import { env } from '../config/env';

export const logger = pino({
  level: env.LOG_LEVEL,
  base: { service: 'order-tracking-worker' },
  timestamp: pino.stdTimeFunctions.isoTime,
});
