import { env, isTelegramConfigured } from '../config/env';
import { logger } from './logger';

const lastAlertByKey = new Map<string, number>();

export async function sendTelegramAlert(
  text: string,
  options: { dedupeKey?: string; cooldownMs?: number } = {}
): Promise<{ sent: boolean; reason?: string }> {
  if (!isTelegramConfigured()) {
    return { sent: false, reason: 'Telegram not configured in .env' };
  }

  const { dedupeKey, cooldownMs = 5 * 60 * 1000 } = options;
  if (dedupeKey) {
    const lastSent = lastAlertByKey.get(dedupeKey) || 0;
    if (Date.now() - lastSent < cooldownMs) {
      return { sent: false, reason: 'Cooldown active' };
    }
    lastAlertByKey.set(dedupeKey, Date.now());
  }

  try {
    const url = `https://api.telegram.org/bot${encodeURIComponent(env.TELEGRAM_BOT_TOKEN)}/sendMessage`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: env.TELEGRAM_CHAT_ID,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      logger.warn({ status: res.status, errBody }, 'Telegram alert API error');
      return { sent: false, reason: `HTTP ${res.status}` };
    }

    return { sent: true };
  } catch (err) {
    logger.warn({ err }, 'Failed sending Telegram alert');
    return { sent: false, reason: err instanceof Error ? err.message : 'Unknown error' };
  }
}
