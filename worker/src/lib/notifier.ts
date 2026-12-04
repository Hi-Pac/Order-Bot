import { env, isTelegramConfigured } from '../config/env';
import { BotOrder, BotReceiptAudit } from '../types/models';
import { logger } from './logger';

const lastAlertByKey = new Map<string, number>();

export function escapeTelegramHtml(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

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

  const chatIds = env.TELEGRAM_CHAT_ID.split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (!chatIds.length) {
    return { sent: false, reason: 'TELEGRAM_CHAT_ID is empty' };
  }

  let anySent = false;
  let lastError = '';

  for (const chatId of chatIds) {
    try {
      const url = `https://api.telegram.org/bot${encodeURIComponent(env.TELEGRAM_BOT_TOKEN)}/sendMessage`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        lastError = `HTTP ${res.status}: ${errBody.slice(0, 120)}`;
        logger.warn({ status: res.status, chatId, errBody }, 'Telegram alert API error');
      } else {
        anySent = true;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'Unknown error';
      logger.warn({ err, chatId }, 'Failed sending Telegram alert');
    }
  }

  return anySent ? { sent: true } : { sent: false, reason: lastError || 'Delivery failed' };
}

export async function sendReceiptAuditTelegramAlert(audit: BotReceiptAudit): Promise<void> {
  if (!['mismatch', 'duplicate', 'bare_extracted'].includes(audit.audit_status)) return;
  if (audit.linked_record_type === 'manual_test') return;

  const titles: Record<string, string> = {
    mismatch: '🚨 <b>تنبيه تدقيق إيصال: اختلاف في البيانات!</b>',
    duplicate: '🔁 <b>تحذير عاجل: إيصال تحويل مكرر!</b>',
    bare_extracted: '📷 <b>إيصال مرسل بدون بيانات نصية (قراءة Gemini)</b>',
  };

  const t = (audit.text_data || {}) as { amount?: number; method?: string; recipient?: string; channel?: string };
  const v = audit.vision || {};
  const issuesText = (audit.issues || [])
    .map((iss) => `• ${escapeTelegramHtml(iss)}`)
    .join('\n');

  const lines = [
    titles[audit.audit_status] || '⚠️ <b>تنبيه تدقيق إيصال</b>',
    '━━━━━━━━━━━━━━━━━',
    `👤 <b>الموظف:</b> ${escapeTelegramHtml(audit.sender_name || '-')}`,
    audit.linked_record_id ? `📌 <b>كود الحركة:</b> <code>${escapeTelegramHtml(audit.linked_record_id)}</code>` : '',
    t.amount
      ? `✍️ <b>ما كتبه الموظف:</b> ${Number(t.amount).toLocaleString('en-US')} ج.م (${escapeTelegramHtml(t.method || '-')} / ${escapeTelegramHtml(t.recipient || t.channel || '-')})`
      : '✍️ <b>ما كتبه الموظف:</b> لم يكتب مبلغاً',
    `👁️ <b>قراءة الإيصال (Gemini):</b> <b>${Number(v.amount || 0).toLocaleString('en-US')} ج.م</b> (${escapeTelegramHtml(v.detectedMethod || '-')} / ${escapeTelegramHtml(v.detectedChannel || '-')})`,
    v.referenceNumber ? `🔢 <b>الرقم المرجعي:</b> <code>${escapeTelegramHtml(v.referenceNumber)}</code>` : '',
    '',
    `❌ <b>الملاحظات المكتشفة:</b>`,
    issuesText || '• يرجى المراجعة',
    '',
    `🔗 <a href="https://order-bot.mo-tiger-789.workers.dev">فتح لوحة التدقيق لاعتماد أو مراجعة الحركة</a>`,
  ].filter((x) => x !== '');

  await sendTelegramAlert(lines.join('\n'), {
    dedupeKey: `receipt_audit:${audit.id}`,
    cooldownMs: 60_000,
  });
}

export async function sendAiReviewOrderTelegramAlert(order: BotOrder): Promise<void> {
  if (!order.ai_parsed || !order.needs_review) return;
  const confPct = Math.round((Number(order.ai_confidence) || 0) * 100);
  const snippet = (order.raw_part1 || '').slice(0, 220);

  const msg = [
    `🤖 <b>طلبية بصيغة غير معتادة — تحتاج مراجعة سريعة</b>`,
    '━━━━━━━━━━━━━━━━━',
    `📌 <b>كود الطلب:</b> <code>${escapeTelegramHtml(order.id)}</code>`,
    `👤 <b>العميل المستخرج:</b> ${escapeTelegramHtml(order.customer_name || 'غير محدد')}`,
    `💰 <b>التحصيل المستخرج:</b> ${Number(order.collection_amount || 0).toLocaleString('en-US')} ج.م`,
    `🎯 <b>نسبة ثقة الذكاء الاصطناعي:</b> ${confPct}%`,
    `📝 <b>نص رسالة الموظف (${escapeTelegramHtml(order.sender_name || '-')}):</b>`,
    `<i>${escapeTelegramHtml(snippet)}</i>`,
    '',
    `🔗 <a href="https://order-bot.mo-tiger-789.workers.dev">مراجعة واعتماد الطلبية</a>`,
  ].join('\n');

  await sendTelegramAlert(msg, {
    dedupeKey: `ai_order:${order.id}`,
    cooldownMs: 60_000,
  });
}
