import { env, isTelegramConfigured } from '../config/env';
import { BotOrder, BotReceiptAudit } from '../types/models';
import { findMatchingCustomer, loadErpCache } from './erp-client';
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
  options: { dedupeKey?: string; cooldownMs?: number; replyMarkup?: Record<string, unknown> } = {}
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
          ...(options.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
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

  const canQuickApply =
    audit.audit_status === 'mismatch' &&
    Boolean(audit.linked_record_id) &&
    ['transfer', 'outflow'].includes(audit.linked_record_type || '') &&
    Number(v.amount || 0) > 0;

  await sendTelegramAlert(lines.join('\n'), {
    dedupeKey: `receipt_audit:${audit.id}`,
    cooldownMs: 60_000,
    replyMarkup: canQuickApply
      ? {
          inline_keyboard: [
            [
              {
                text: `⚡ اعتمد مبلغ الإيصال (${Number(v.amount).toLocaleString('en-US')} ج.م) وعدّل السجل`,
                callback_data: `hitl:vapply:${audit.id}`,
              },
            ],
          ],
        }
      : undefined,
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

export async function sendAuditSummaryTelegramAlert(report: {
  range: { from: string; to: string };
  summary: {
    orders: Record<string, number>;
    transfers: Record<string, number>;
    outflows: Record<string, number>;
    wallet: {
      botWalletBalance: number;
      erpLatestWalletBal: number | null;
      walletVariance: number | null;
    };
  };
}): Promise<{ sent: boolean; reason?: string }> {
  const w = report.summary.wallet;
  const o = report.summary.orders;
  const t = report.summary.transfers;
  const out = report.summary.outflows;
  const varianceLine =
    w.walletVariance !== null
      ? Math.abs(w.walletVariance) < 0.01
        ? '✅ <b>محفظة المكتب:</b> متطابقة 100% مع الـ ERP'
        : `🚨 <b>فرق محفظة المكتب:</b> <b>${w.walletVariance.toLocaleString('en-US')} ج.م</b> (البوت ${w.botWalletBalance.toLocaleString('en-US')} / ERP ${Number(w.erpLatestWalletBal || 0).toLocaleString('en-US')})`
      : `💰 <b>رصيد المحفظة (البوت):</b> ${w.botWalletBalance.toLocaleString('en-US')} ج.م`;

  const lines = [
    '🛡️ <b>تقرير رادار التدقيق العابر (البوت ↔ Elharamain ERP)</b>',
    `📅 <b>الفترة:</b> ${escapeTelegramHtml(report.range.from)} ← ${escapeTelegramHtml(report.range.to)}`,
    '━━━━━━━━━━━━━━━━━',
    varianceLine,
    '',
    `📦 <b>الطلبيات:</b> ✅ ${o.matched || 0} مطابق | ⚠️ ${o.missing_bot_amount || 0} ناقص مبلغ | 💰 ${o.amount_mismatch || 0} فرق مبلغ | 🔄 ${o.status_mismatch || 0} فرق حالة | 🔗 ${o.suggested_match || 0} تطابق مقترح | ❌ ${o.missing_in_erp || 0} ناقص بالـ ERP`,
    `💸 <b>التحويلات الإلكترونية:</b> ✅ ${t.matched || 0} مطابق | 🏦 ${t.channel_mismatch || 0} فرق قناة | 💰 ${t.amount_mismatch || 0} فرق مبلغ | 🔗 ${t.suggested_match || 0} تطابق مقترح | ❌ ${t.missing_in_erp || 0} ناقص بالـ ERP | ℹ️ ${t.missing_in_bot || 0} ناقص بالبوت`,
    `📤 <b>المنصرف والمحفظة:</b> ✅ ${out.matched || 0} مطابق | ❌ ${out.missing_in_erp || 0} ناقص بالـ ERP | ℹ️ ${out.missing_in_bot || 0} ناقص بالبوت`,
    '',
    `🔗 <a href="https://order-bot.mo-tiger-789.workers.dev">فتح رادار التدقيق للمراجعة والمعالجة الفورية</a>`,
  ];

  return sendTelegramAlert(lines.join('\n'));
}

export async function sendRecordEditTelegramAlert(params: {
  recordType: 'order' | 'transfer' | 'outflow';
  recordId: string;
  customerName: string;
  senderName: string;
  groupName: string;
  changes: string[];
  actionLabel?: string;
}): Promise<void> {
  const icon = params.recordType === 'order' ? '📦' : params.recordType === 'transfer' ? '💸' : '📤';
  const typeAr = params.recordType === 'order' ? 'طلبية' : params.recordType === 'transfer' ? 'تحويل' : 'منصرف';
  const title = params.actionLabel || `✏️ <b>تعديل على ${typeAr} مسجّلة</b>`;

  // Cross-ERP Edit Guard: warn loudly if this customer already has a recent ERP invoice/collection!
  let erpMatchNote = `💡 <i>يرجى التأكد من مطابقة التعديل في Elharamain ERP إذا كانت الحركة قد سُجّلت بالفعل.</i>`;
  try {
    const cache = await loadErpCache();
    const cust = findMatchingCustomer(cache.customers || [], params.customerName);
    if (cust) {
      const cutoffMs = Date.now() - 4 * 24 * 3600 * 1000;
      if (params.recordType === 'order') {
        const erpInv = (cache.recent_invoices || []).find(
          (i) => i.status !== 'cancelled' && i.customer_id === cust.id && new Date(i.date).getTime() >= cutoffMs
        );
        if (erpInv) {
          erpMatchNote = `🚨 <b>تنبيه ERP هام:</b> توجد فاتورة حديثة للعميل مسجّلة بالفعل في Elharamain ERP (<code>${escapeTelegramHtml(erpInv.serial || erpInv.id)}</code> بمبلغ ${Number(erpInv.net_amount || 0).toLocaleString('en-US')} ج.م) — <b>يلزم مراجعة وتعديل الـ ERP يدوياً!</b>`;
        }
      } else if (params.recordType === 'transfer') {
        const erpCol = (cache.collections || []).find(
          (c) => c.customer_id === cust.id && new Date(c.date).getTime() >= cutoffMs
        );
        if (erpCol) {
          erpMatchNote = `🚨 <b>تنبيه ERP هام:</b> يوجد تحصيل حديث للعميل مسجّل بالفعل في Elharamain ERP بتاريخ ${escapeTelegramHtml(erpCol.date)} (${Number(erpCol.amount || 0).toLocaleString('en-US')} ج.م) — <b>يلزم مراجعة وتعديل الـ ERP يدوياً!</b>`;
        }
      }
    }
  } catch {
    // Non-blocking fallback
  }

  const lines = [
    `${icon} ${title}`,
    '━━━━━━━━━━━━━━━━━',
    `📌 <b>الكود:</b> <code>${escapeTelegramHtml(params.recordId)}</code>`,
    `👤 <b>العميل/المستفيد:</b> ${escapeTelegramHtml(params.customerName || '-')}`,
    `✍️ <b>بواسطة الموظف:</b> ${escapeTelegramHtml(params.senderName || '-')}`,
    `💬 <b>الجروب:</b> ${escapeTelegramHtml(params.groupName || '-')}`,
    '',
    `📋 <b>تفاصيل التغيير:</b>`,
    ...params.changes.map((c) => `• ${escapeTelegramHtml(c)}`),
    '',
    erpMatchNote,
  ];

  await sendTelegramAlert(lines.join('\n'), {
    dedupeKey: `record_edit:${params.recordId}:${params.changes.join('|')}`,
    cooldownMs: 15_000,
  });
}
