import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { env, getAllowedOrigins, isErpConfigured } from './config/env';
import { syncFromERP } from './lib/erp-client';
import { logger } from './lib/logger';
import { sendTelegramAlert } from './lib/notifier';
import { apiRouter } from './routes/api';
import { startTelegramCallbackPoller } from './services/hitl-approval';
import { startDailyExecutiveDigestScheduler } from './services/telegram-executive';
import { whatsappManager } from './whatsapp/manager';

process.on('uncaughtException', (err) => {
  logger.error({ err }, 'Uncaught exception kept server alive');
  void sendTelegramAlert(`⚠️ <b>خطأ غير متوقع في Worker</b>\n<code>${err.message.slice(0, 200)}</code>`, {
    dedupeKey: 'uncaught_exception',
    cooldownMs: 10 * 60 * 1000,
  });
});

process.on('unhandledRejection', (reason) => {
  logger.warn({ reason }, 'Unhandled promise rejection');
});

const app = express();

app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

const allowedOrigins = getAllowedOrigins();
const BUILTIN_ALLOWED_ORIGINS = new Set([
  'https://hi-pac.github.io',
  'https://92-5-19-52.sslip.io',
]);
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (
        allowedOrigins.includes('*') ||
        allowedOrigins.includes(origin) ||
        BUILTIN_ALLOWED_ORIGINS.has(origin) ||
        origin.endsWith('.workers.dev') ||
        origin.endsWith('.pages.dev')
      ) {
        return callback(null, true);
      }
      callback(new Error(`Origin ${origin} not allowed by CORS`));
    },
    credentials: true,
  })
);

// 15 MB limit so base64 receipt images/PDFs never fail with 413 Payload Too Large
app.use(express.json({ limit: '15mb' }));

// Public health check for Railway / Docker / Fly.io
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'order-tracking-worker-v2',
    whatsappStatus: whatsappManager.status,
    uptimeSec: Math.floor(process.uptime()),
  });
});

app.use('/api', apiRouter);

app.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'Order & Transfer Bot Worker V2 started');
  void whatsappManager.init();

  startTelegramCallbackPoller(async (groupId, text, quoteMsgId) => {
    await whatsappManager.sendTestMessage(groupId, text, quoteMsgId);
  });
  startDailyExecutiveDigestScheduler();

  if (isErpConfigured()) {
    void syncFromERP()
      .then((r) => logger.info({ counts: r.counts }, 'Initial Read-Only ERP sync complete'))
      .catch((err) => logger.warn({ err }, 'Initial ERP sync warning'));

    const syncMs = env.ERP_SYNC_INTERVAL_MINUTES * 60 * 1000;
    setInterval(() => {
      void syncFromERP().catch((err) => logger.warn({ err }, 'Scheduled ERP sync warning'));
    }, syncMs);
  }
});
