import crypto from 'node:crypto';
import { env, isBotSupabaseConfigured, isTelegramConfigured } from '../config/env';
import { logger } from '../lib/logger';
import { escapeTelegramHtml } from '../lib/notifier';
import { getBotSupabase, getSettings, saveSettings } from '../lib/supabase';
import { mergeDistributorSubCustomers } from './distributors';
import { addLearnedPricingRule } from './order-pricing';
import { applyReceiptAuditAmount } from './vision-audit';

export type HitlWarningKind =
  | 'transfer_rejection'
  | 'bare_media_warning'
  | 'order_missing_part2'
  | 'order_pricing_mismatch'
  | 'deleted_message_warning'
  | 'deleted_receipt_image'
  | 'edit_missing_reply_warning'
  | 'near_duplicate_transfer'
  | 'test_preview';

export type HitlDecision = 'approved' | 'rejected_not_issue' | 'ignored';

export interface HitlConfig {
  requireTelegramApprovalForWarnings: boolean;
  approvalTtlHours: number;
}

export interface HitlApprovalMeta {
  orderId?: string;
  customerName?: string;
  erpCustomer?: string | null;
  expectedCollection?: number;
  actualCollection?: number;
  diff?: number;
}

export interface HitlPendingApproval {
  id: string;
  kind: HitlWarningKind;
  groupId: string;
  groupName: string;
  senderName: string;
  originalMsgId?: string;
  rawMessage: string;
  detectedReason: string;
  proposedReply: string;
  metadata?: HitlApprovalMeta;
  telegramChatId: string;
  telegramMessageId: number | null;
  createdAt: string;
  expiresAt: string;
  status: 'pending' | HitlDecision | 'expired';
  decidedAt: string | null;
  decidedBy: string;
  ownerReason?: string;
  learnedRuleSummary?: string;
}

export interface HitlLearningRecord {
  id: string;
  kind: HitlWarningKind;
  groupName: string;
  senderName: string;
  rawMessage: string;
  detectedReason: string;
  proposedReply: string;
  decision: HitlDecision;
  decidedAt: string;
  decidedBy: string;
  ownerReason?: string;
  learnedRuleSummary?: string;
}

interface AwaitingReasonEntry {
  approvalId: string;
  chatId: string;
  requestedBy: string;
  requestedAt: string;
}

const KEY_CONFIG = '__hitl_config__';
const KEY_PENDING = '__hitl_pending__';
const KEY_LEARNING = '__hitl_learning_log__';
const KEY_AWAITING_REASON = '__hitl_awaiting_reason__';

const DEFAULT_CONFIG: HitlConfig = {
  requireTelegramApprovalForWarnings: true,
  approvalTtlHours: 4,
};

let configCache: { value: HitlConfig; loadedAt: number } | null = null;
let pollerStarted = false;
let pollerOffset = 0;
let learningInvalidator: (() => void) | null = null;

export function registerHitlLearningInvalidator(fn: () => void): void {
  learningInvalidator = fn;
}

async function readStore<T>(key: string, fallback: T): Promise<T> {
  if (!isBotSupabaseConfigured()) return fallback;
  try {
    const { data } = await getBotSupabase()
      .from('bot_monthly_openings')
      .select('balances')
      .eq('period_ym', key)
      .maybeSingle();
    if (!data?.balances) return fallback;
    return data.balances as T;
  } catch (err) {
    logger.warn({ err, key }, 'Failed reading HITL store');
    return fallback;
  }
}

async function writeStore(key: string, payload: unknown): Promise<void> {
  if (!isBotSupabaseConfigured()) return;
  const { error } = await getBotSupabase()
    .from('bot_monthly_openings')
    .upsert(
      {
        period_ym: key,
        locked_at: new Date().toISOString(),
        balances: payload,
      },
      { onConflict: 'period_ym' }
    );
  if (error) {
    logger.error({ error, key }, 'Failed writing HITL store');
    throw error;
  }
}

export async function getHitlConfig(): Promise<HitlConfig> {
  if (configCache && Date.now() - configCache.loadedAt < 30_000) {
    return configCache.value;
  }
  const saved = await readStore<Partial<HitlConfig>>(KEY_CONFIG, {});
  const merged: HitlConfig = {
    requireTelegramApprovalForWarnings:
      saved.requireTelegramApprovalForWarnings !== undefined
        ? Boolean(saved.requireTelegramApprovalForWarnings)
        : DEFAULT_CONFIG.requireTelegramApprovalForWarnings,
    approvalTtlHours: Number(saved.approvalTtlHours) > 0 ? Number(saved.approvalTtlHours) : DEFAULT_CONFIG.approvalTtlHours,
  };
  configCache = { value: merged, loadedAt: Date.now() };
  return merged;
}

export async function saveHitlConfig(patch: Partial<HitlConfig>): Promise<HitlConfig> {
  const cur = await getHitlConfig();
  const next: HitlConfig = {
    requireTelegramApprovalForWarnings:
      patch.requireTelegramApprovalForWarnings !== undefined
        ? Boolean(patch.requireTelegramApprovalForWarnings)
        : cur.requireTelegramApprovalForWarnings,
    approvalTtlHours:
      patch.approvalTtlHours !== undefined && Number(patch.approvalTtlHours) > 0
        ? Number(patch.approvalTtlHours)
        : cur.approvalTtlHours,
  };
  await writeStore(KEY_CONFIG, next);
  configCache = { value: next, loadedAt: Date.now() };
  return next;
}

export async function getHitlLearningLog(): Promise<HitlLearningRecord[]> {
  const store = await readStore<{ items?: HitlLearningRecord[] }>(KEY_LEARNING, { items: [] });
  return Array.isArray(store.items) ? store.items : [];
}

export async function getHitlPendingMap(): Promise<Record<string, HitlPendingApproval>> {
  return readStore<Record<string, HitlPendingApproval>>(KEY_PENDING, {});
}

export async function getHitlDashboardState() {
  const [config, pendingMap, learningLog] = await Promise.all([
    getHitlConfig(),
    getHitlPendingMap(),
    getHitlLearningLog(),
  ]);

  const nowMs = Date.now();
  const pendingList = Object.values(pendingMap)
    .map((item) => {
      if (item.status === 'pending' && new Date(item.expiresAt).getTime() < nowMs) {
        return { ...item, status: 'expired' as const };
      }
      return item;
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const activePending = pendingList.filter((i) => i.status === 'pending');
  const approvedCount = learningLog.filter((i) => i.decision === 'approved').length;
  const rejectedCount = learningLog.filter((i) => i.decision === 'rejected_not_issue').length;
  const ignoredCount = learningLog.filter((i) => i.decision === 'ignored').length;

  return {
    config,
    stats: {
      pendingCount: activePending.length,
      approvedCount,
      rejectedCount,
      ignoredCount,
      totalDecisions: learningLog.length,
    },
    pending: activePending.slice(0, 50),
    learningLog: learningLog.slice(0, 60),
  };
}

function getPrimaryTelegramChatId(): string {
  return env.TELEGRAM_CHAT_ID.split(',')
    .map((s) => s.trim())
    .filter(Boolean)[0] || '';
}

function formatKindLabel(kind: HitlWarningKind): string {
  switch (kind) {
    case 'transfer_rejection':
      return '💸 تنبيه/رفض رسالة تحويل';
    case 'bare_media_warning':
      return '📷 صورة إيصال بدون بيانات نصية';
    case 'order_missing_part2':
      return '📦 طلبية ناقصة مبلغ التحصيل (الجزء الثاني)';
    case 'order_pricing_mismatch':
      return '🧮 مراجعة حساب طلبية (اختلاف مع أسعار وخصومات الـ ERP)';
    case 'deleted_message_warning':
      return '🗑️ مخالفة: موظف مسح رسالة من الجروب!';
    case 'deleted_receipt_image':
      return '🖼️ تنبيه: موظف مسح صورة الإيصال مع بقاء النص!';
    case 'edit_missing_reply_warning':
      return '✏️ أمر تعديل بدون عمل Reply على الرسالة الأصلية';
    case 'near_duplicate_transfer':
      return '🔁 تكرار قريب بدون إيصال ثانٍ (خلال 10 دقائق)';
    case 'test_preview':
      return '🧪 بطاقة مراجعة تجريبية (لن تُرسل لأي جروب واتساب)';
    default:
      return '⚠️ توجيه للموظف';
  }
}

export function buildApprovalTelegramHtml(item: HitlPendingApproval, finalStamp = ''): string {
  const rawPreview = (item.rawMessage || '(بدون نص — صورة فقط)').slice(0, 320);
  const replyPreview = (item.proposedReply || '').slice(0, 450);

  const lines = [
    `🛡️ <b>طلب مراجعة قبل الرد على الموظف</b>`,
    `${escapeTelegramHtml(formatKindLabel(item.kind))}`,
    '━━━━━━━━━━━━━━━━━',
    `💬 <b>الجروب:</b> ${escapeTelegramHtml(item.groupName || '-')}`,
    `👤 <b>الموظف:</b> ${escapeTelegramHtml(item.senderName || '-')}`,
    `📌 <b>رقم المراجعة:</b> <code>${escapeTelegramHtml(item.id)}</code>`,
    '',
    `📩 <b>رسالة الموظف الأصلية:</b>`,
    `<i>${escapeTelegramHtml(rawPreview)}</i>`,
    '',
    `🔍 <b>المشكلة التي رصدها البوت:</b>`,
    escapeTelegramHtml(item.detectedReason || '-'),
    '',
    `📤 <b>الرد المقترح إرساله على الواتساب:</b>`,
    `<pre>${escapeTelegramHtml(replyPreview)}</pre>`,
  ];

  if (finalStamp) {
    lines.push('', '━━━━━━━━━━━━━━━━━', finalStamp);
  } else {
    lines.push('', '👇 <b>هل هذه مشكلة حقيقية وتريد إرسال التوجيه للموظف؟</b>');
  }

  return lines.join('\n');
}

async function telegramApi<T = unknown>(method: string, body: Record<string, unknown>): Promise<T | null> {
  if (!isTelegramConfigured()) return null;
  const url = `https://api.telegram.org/bot${encodeURIComponent(env.TELEGRAM_BOT_TOKEN)}/${method}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    logger.warn({ method, status: res.status, errText: errText.slice(0, 180) }, 'Telegram HITL API warning');
    return null;
  }
  const json = (await res.json()) as { ok?: boolean; result?: T };
  return json.ok ? (json.result ?? null) : null;
}

/**
 * Main Gate for employee-facing warning/rejection/correction replies.
 * - When HITL approval mode is OFF (or Telegram isn't configured), calls `sendDirectly()`.
 * - When HITL approval mode is ON, holds the WhatsApp reply and asks the admin on Telegram first!
 */
function buildDefaultCardKeyboard(id: string) {
  return {
    inline_keyboard: [
      [{ text: '✅ موافق — أرسل للموظف على واتساب', callback_data: `hitl:apr:${id}` }],
      [
        { text: '📝 رفض مع سبب (تعلّم)', callback_data: `hitl:rejr:${id}` },
        { text: '❌ رفض سريع', callback_data: `hitl:rej:${id}` },
      ],
      [{ text: '🔇 تجاهل هذه المرة', callback_data: `hitl:ign:${id}` }],
    ],
  };
}

function buildPricingReasonKeyboard(id: string) {
  return {
    inline_keyboard: [
      [
        { text: '💰 خصم خاص / شريحة عميل', callback_data: `hitl:qrsn:${id}:discount` },
        { text: '💳 عربون محوّل / دفع مسبق', callback_data: `hitl:qrsn:${id}:deposit` },
      ],
      [
        { text: '📒 شامل حساب قديم / شحن', callback_data: `hitl:qrsn:${id}:oldbal` },
        { text: '👥 عميل تابع لموزع', callback_data: `hitl:qrsn:${id}:dist` },
      ],
      [
        { text: '✍️ كتابة سبب مخصص (أرسل رسالة)', callback_data: `hitl:wrsn:${id}` },
        { text: '↩️ رجوع', callback_data: `hitl:back:${id}` },
      ],
    ],
  };
}

export async function requestEmployeeWarningApproval(params: {
  kind: HitlWarningKind;
  groupId: string;
  groupName: string;
  senderName: string;
  originalMsgId?: string;
  rawMessage: string;
  detectedReason: string;
  proposedReply: string;
  metadata?: HitlApprovalMeta;
  forceHoldForOwner?: boolean;
  sendDirectly: () => Promise<void>;
}): Promise<{ queuedForApproval: boolean; approvalId?: string }> {
  const cfg = await getHitlConfig();
  const chatId = getPrimaryTelegramChatId();

  if ((!cfg.requireTelegramApprovalForWarnings && !params.forceHoldForOwner) || !isTelegramConfigured() || !chatId) {
    if (!params.forceHoldForOwner) {
      await params.sendDirectly();
    }
    return { queuedForApproval: false };
  }

  const now = new Date();
  const id = `AP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const expiresAt = new Date(now.getTime() + cfg.approvalTtlHours * 3600 * 1000).toISOString();

  const item: HitlPendingApproval = {
    id,
    kind: params.kind,
    groupId: params.groupId,
    groupName: params.groupName,
    senderName: params.senderName,
    originalMsgId: params.originalMsgId || '',
    rawMessage: params.rawMessage,
    detectedReason: params.detectedReason,
    proposedReply: params.proposedReply,
    metadata: params.metadata,
    telegramChatId: chatId,
    telegramMessageId: null,
    createdAt: now.toISOString(),
    expiresAt,
    status: 'pending',
    decidedAt: null,
    decidedBy: '',
  };

  const sent = await telegramApi<{ message_id?: number }>('sendMessage', {
    chat_id: chatId,
    text: buildApprovalTelegramHtml(item),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: buildDefaultCardKeyboard(id),
  });

  if (!sent?.message_id) {
    // Safety: NEVER spam employee if Telegram failed temporarily; just log warning!
    logger.warn({ id, groupName: params.groupName }, 'Could not deliver HITL approval card to Telegram; warning held back safely');
    return { queuedForApproval: true, approvalId: id };
  }

  item.telegramMessageId = sent.message_id;

  const pendingMap = await getHitlPendingMap();
  // Prune old decided/expired entries > 48h to keep JSONB compact
  const pruneCutoff = Date.now() - 48 * 3600 * 1000;
  for (const [k, v] of Object.entries(pendingMap)) {
    if (v.status !== 'pending' && new Date(v.createdAt).getTime() < pruneCutoff) {
      delete pendingMap[k];
    }
  }
  pendingMap[id] = item;
  await writeStore(KEY_PENDING, pendingMap);

  logger.info({ approvalId: id, kind: params.kind, senderName: params.senderName }, 'Held employee warning pending Telegram approval');
  return { queuedForApproval: true, approvalId: id };
}

export async function sendTestApprovalCard(): Promise<{ sent: boolean; approvalId?: string }> {
  const res = await requestEmployeeWarningApproval({
    kind: 'test_preview',
    groupId: '',
    groupName: 'معاينة تجريبية (لا تُرسل لواتساب)',
    senderName: 'موظف تجريبي',
    rawMessage: 'وارد\nمحمد أحمد\n5000\nتحصيل اليوم',
    detectedReason: 'طريقة الدفع غير محددة (مثال تجريبي لاختبار أزرار الموافقة والرفض)',
    proposedReply:
      '⚠️ *تنبيه: لم يتم تسجيل التحويل*\n━━━━━━━━━━━━━━━━━\n❌ *سبب الرفض:*\n• طريقة الدفع غير محددة.\n📌 يرجى إعادة الإرسال طبقاً للرسالة المثبتة.',
    sendDirectly: async () => {},
  });
  return { sent: res.queuedForApproval, approvalId: res.approvalId };
}

export type SendWaGroupFn = (groupId: string, text: string, quoteMsgId?: string) => Promise<void>;

export async function decidePendingApproval(
  id: string,
  action: 'apr' | 'rej' | 'ign',
  decidedBy: string,
  sendWaFn: SendWaGroupFn,
  ownerReason = ''
): Promise<{
  ok: boolean;
  message: string;
  status: string;
  item?: HitlPendingApproval;
  learnedRuleSummary?: string;
  applyActionAr?: string;
}> {
  const pendingMap = await getHitlPendingMap();
  const item = pendingMap[id];
  if (!item) {
    return { ok: false, message: 'لم يتم العثور على طلب المراجعة (قد يكون منتهياً)', status: 'not_found' };
  }

  if (item.status !== 'pending') {
    return { ok: true, message: `تم اتخاذ قرار مسبقاً (${item.status})`, status: item.status, item };
  }

  const nowIso = new Date().toISOString();
  const isExpired = new Date(item.expiresAt).getTime() < Date.now();
  if (action === 'apr' && isExpired) {
    item.status = 'expired';
    item.decidedAt = nowIso;
    item.decidedBy = decidedBy;
    pendingMap[id] = item;
    await writeStore(KEY_PENDING, pendingMap);

    if (item.telegramChatId && item.telegramMessageId) {
      await telegramApi('editMessageText', {
        chat_id: item.telegramChatId,
        message_id: item.telegramMessageId,
        text: buildApprovalTelegramHtml(item, '⏱️ <b>انتهت صلاحية المراجعة (&gt; 4 ساعات) — لم يُرسل الرد للموظف.</b>'),
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [] },
      });
    }
    return { ok: false, message: 'انتهت صلاحية المراجعة ولم يُرسل الرد', status: 'expired', item };
  }

  let decision: HitlDecision = 'ignored';
  let stamp = '';
  let toastMsg = '';
  let learnedRuleSummary = '';
  let applyActionAr = '';
  const cleanReason = ownerReason.trim();

  if (action === 'apr') {
    decision = 'approved';
    if (item.kind !== 'test_preview' && item.groupId) {
      const replyBody =
        item.senderName && !item.proposedReply.includes(item.senderName)
          ? `👤 *(${item.senderName})*\n${item.proposedReply}`
          : item.proposedReply;
      await sendWaFn(item.groupId, replyBody, item.originalMsgId || undefined);
      stamp = `✅ <b>تم الاعتماد وإرسال التوجيه للموظف على واتساب</b> (بواسطة ${escapeTelegramHtml(decidedBy)})`;
      toastMsg = '✅ تم الاعتماد وإرسال التوجيه للموظف!';
    } else {
      stamp = `✅ <b>تم اختبار زر الموافقة بنجاح!</b> (بطاقة تجريبية — لم يُرسل لواتساب)`;
      toastMsg = '✅ اختبار الموافقة نجح بنجاح!';
    }
  } else if (action === 'rej') {
    decision = 'rejected_not_issue';
    if (cleanReason && item.kind !== 'test_preview') {
      const { analyzeOwnerLearningReason } = await import('../parsers/ai-fallback');
      const analyzed = await analyzeOwnerLearningReason({
        ownerReason: cleanReason,
        cardKind: item.kind,
        rawMessage: item.rawMessage,
        detectedReason: item.detectedReason,
        customerName: item.metadata?.customerName || item.metadata?.erpCustomer || '',
        expectedCollection: item.metadata?.expectedCollection,
        actualCollection: item.metadata?.actualCollection,
        diff: item.metadata?.diff,
      });
      learnedRuleSummary = analyzed.summaryAr;
      applyActionAr = analyzed.applyActionAr;

      // Persist structured learned pricing / distributor rule so future orders apply it mathematically!
      await addLearnedPricingRule({
        type: analyzed.ruleType,
        customerName: analyzed.customerName || item.metadata?.customerName || undefined,
        distributorName: analyzed.distributorName || undefined,
        discountPct: analyzed.discountPct ?? undefined,
        productKeyword: analyzed.productKeyword || undefined,
        minQty: analyzed.minQty ?? undefined,
        deltaAmount: analyzed.deltaAmount ?? undefined,
        erpProductName: analyzed.erpProductName || undefined,
        unitPrice: analyzed.unitPrice ?? undefined,
        summaryAr: analyzed.summaryAr,
        rawOwnerReason: cleanReason,
        createdBy: decidedBy,
        sourceApprovalId: item.id,
      });

      // If owner taught us a distributor link ("العميل ده تبع حلمي"), auto-add to bot_settings.distributor_groups!
      if (analyzed.ruleType === 'distributor_link' && analyzed.distributorName && (analyzed.customerName || item.metadata?.customerName)) {
        try {
          const sub = analyzed.customerName || item.metadata?.customerName || '';
          const curSettings = await getSettings();
          const nextGroups = mergeDistributorSubCustomers(curSettings.distributor_groups || [], analyzed.distributorName, [sub]);
          await saveSettings({ distributor_groups: nextGroups });
          logger.info({ distributor: analyzed.distributorName, sub }, 'Auto-added distributor link from Telegram owner reason');
        } catch (err) {
          logger.warn({ err }, 'Could not auto-save distributor link into settings');
        }
      }

      stamp =
        `❌ <b>تم الرفض وتعلّم البوت من سببك 🧠</b>\n` +
        `📝 <b>سببك:</b> ${escapeTelegramHtml(cleanReason)}\n` +
        `📌 <b>القاعدة المحفوظة:</b> ${escapeTelegramHtml(learnedRuleSummary)}`;
      toastMsg = '🧠 تم الرفض وحفظ السبب كقاعدة تعلّم دائمة!';
    } else {
      stamp = `❌ <b>تم الرفض (ليست مشكلة) — لم يُرسل للموظف وتم حفظها في سجل تعلّم البوت 🧠</b>`;
      toastMsg = '❌ تم الرفض وحفظ المثال لتدريب البوت 🧠';
    }
  } else {
    decision = 'ignored';
    stamp = cleanReason
      ? `🔇 <b>تم التجاهل لهذه المرة</b> — السبب: ${escapeTelegramHtml(cleanReason)}`
      : `🔇 <b>تم التجاهل لهذه المرة فقط — لم يُرسل للموظف</b>`;
    toastMsg = '🔇 تم التجاهل بنجاح';
  }

  item.status = decision;
  item.decidedAt = nowIso;
  item.decidedBy = decidedBy;
  if (cleanReason) item.ownerReason = cleanReason;
  if (learnedRuleSummary) item.learnedRuleSummary = learnedRuleSummary;
  pendingMap[id] = item;
  await writeStore(KEY_PENDING, pendingMap);

  // Clear awaiting reason slot if it pointed to this card
  const awaitingMap = await readStore<Record<string, AwaitingReasonEntry>>(KEY_AWAITING_REASON, {});
  let awaitingChanged = false;
  for (const [k, v] of Object.entries(awaitingMap)) {
    if (v.approvalId === id) {
      delete awaitingMap[k];
      awaitingChanged = true;
    }
  }
  if (awaitingChanged) {
    await writeStore(KEY_AWAITING_REASON, awaitingMap);
  }

  // Record in Active Learning Log (skip test_preview so test clicks don't pollute real training!)
  if (item.kind !== 'test_preview') {
    const log = await getHitlLearningLog();
    log.unshift({
      id: item.id,
      kind: item.kind,
      groupName: item.groupName,
      senderName: item.senderName,
      rawMessage: item.rawMessage,
      detectedReason: item.detectedReason,
      proposedReply: item.proposedReply,
      decision,
      decidedAt: nowIso,
      decidedBy,
      ...(cleanReason ? { ownerReason: cleanReason } : {}),
      ...(learnedRuleSummary ? { learnedRuleSummary } : {}),
    });
    await writeStore(KEY_LEARNING, { items: log.slice(0, 200) });
    if (decision === 'rejected_not_issue' && learningInvalidator) {
      learningInvalidator();
    }
  }

  // Update the Telegram card cleanly & remove buttons so it cannot be clicked twice
  if (item.telegramChatId && item.telegramMessageId) {
    await telegramApi('editMessageText', {
      chat_id: item.telegramChatId,
      message_id: item.telegramMessageId,
      text: buildApprovalTelegramHtml(item, stamp),
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [] },
    });
  }

  return { ok: true, message: toastMsg, status: decision, item, learnedRuleSummary, applyActionAr };
}

/**
 * Starts lightweight Telegram long-polling for `callback_query`, `message`, and `channel_post`
 * so tapping Approve / Reject-with-Reason / Ignore buttons AND typing custom reasons in Telegram
 * executes and teaches the bot in real time!
 */
export function startTelegramCallbackPoller(sendWaFn: SendWaGroupFn): void {
  if (pollerStarted || !isTelegramConfigured()) return;
  pollerStarted = true;
  logger.info('Starting Telegram HITL listener (callback_query + reason learning long-polling)');

  const pollOnce = async () => {
    while (pollerStarted) {
      try {
        const url =
          `https://api.telegram.org/bot${encodeURIComponent(env.TELEGRAM_BOT_TOKEN)}/getUpdates` +
          `?timeout=25&offset=${pollerOffset}&allowed_updates=${encodeURIComponent(JSON.stringify(['callback_query', 'message', 'channel_post']))}`;
        const res = await fetch(url, { method: 'GET' });
        if (!res.ok) {
          await new Promise((r) => setTimeout(r, 5000));
          continue;
        }
        const json = (await res.json()) as {
          ok?: boolean;
          result?: Array<{
            update_id: number;
            callback_query?: {
              id: string;
              from?: { first_name?: string; username?: string };
              data?: string;
              message?: { chat?: { id?: number | string }; message_id?: number; text?: string };
            };
            message?: {
              message_id?: number;
              chat?: { id?: number | string };
              from?: { is_bot?: boolean; first_name?: string; username?: string };
              text?: string;
              reply_to_message?: { message_id?: number };
            };
            channel_post?: {
              message_id?: number;
              chat?: { id?: number | string };
              author_signature?: string;
              text?: string;
              reply_to_message?: { message_id?: number };
            };
          }>;
        };

        for (const upd of json.result || []) {
          pollerOffset = Math.max(pollerOffset, upd.update_id + 1);

          // 1) Handle owner's free-text reason messages (in channel OR private chat)
          const incomingPost = upd.message || upd.channel_post;
          if (incomingPost?.text && incomingPost.chat?.id) {
            const isFromBot = Boolean(upd.message?.from?.is_bot);
            if (isFromBot) continue;
            const chatIdStr = String(incomingPost.chat.id);
            const text = incomingPost.text.trim();
            if (!text || text.startsWith('/')) continue;

            const actor =
              upd.message?.from?.first_name ||
              upd.message?.from?.username ||
              upd.channel_post?.author_signature ||
              'المدير';

            // Match either via direct Reply to a pending HITL card OR via active awaiting_reason slot (< 20 min)
            let matchedApprovalId = '';
            const replyToId = incomingPost.reply_to_message?.message_id;
            const pendingMap = await getHitlPendingMap();
            if (text.startsWith('/')) {
              try {
                const { handleTelegramExecutiveCommand } = await import('./telegram-executive');
                const replyHtml = await handleTelegramExecutiveCommand(text, chatIdStr);
                if (replyHtml) {
                  await telegramApi('sendMessage', {
                    chat_id: chatIdStr,
                    text: replyHtml,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                  });
                  continue;
                }
              } catch (err) {
                logger.warn({ err, text }, 'Telegram executive command failed');
              }
            }
            if (replyToId) {
              const foundByReply = Object.values(pendingMap).find(
                (p) => p.status === 'pending' && p.telegramMessageId === replyToId
              );
              if (foundByReply) matchedApprovalId = foundByReply.id;
            }
            if (!matchedApprovalId) {
              const awaitingMap = await readStore<Record<string, AwaitingReasonEntry>>(KEY_AWAITING_REASON, {});
              const slot = awaitingMap[chatIdStr];
              if (slot && Date.now() - new Date(slot.requestedAt).getTime() <= 20 * 60 * 1000) {
                if (pendingMap[slot.approvalId]?.status === 'pending') {
                  matchedApprovalId = slot.approvalId;
                }
              }
            }

            if (matchedApprovalId) {
              try {
                const resDecide = await decidePendingApproval(matchedApprovalId, 'rej', actor, sendWaFn, text);
                if (resDecide.ok) {
                  await telegramApi('sendMessage', {
                    chat_id: chatIdStr,
                    text:
                      `🧠 <b>تم استلام سببك وتعلّم البوت بنجاح!</b>\n` +
                      `━━━━━━━━━━━━━━━━━\n` +
                      `📌 <b>رقم المراجعة:</b> <code>${escapeTelegramHtml(matchedApprovalId)}</code>\n` +
                      `📝 <b>القاعدة المستخلصة:</b> ${escapeTelegramHtml(resDecide.learnedRuleSummary || text)}\n` +
                      `✅ <b>مستقبلاً:</b> ${escapeTelegramHtml(resDecide.applyActionAr || 'سيتم مراعاة هذا السبب تلقائياً')}`,
                    parse_mode: 'HTML',
                  });
                }
              } catch (err) {
                logger.error({ err, matchedApprovalId }, 'Failed applying owner reason from Telegram text');
              }
            }
            continue;
          }

          // 2) Handle inline keyboard button taps
          const cb = upd.callback_query;
          if (!cb?.data || !cb.data.startsWith('hitl:')) continue;

          const parts = cb.data.split(':');
          const action = parts[1];
          const targetId = parts[2];
          const extra = parts[3] || '';
          if (!targetId) continue;

          if (action === 'vapply') {
            try {
              const applied = await applyReceiptAuditAmount(targetId);
              await telegramApi('answerCallbackQuery', {
                callback_query_id: cb.id,
                text: `✅ تم اعتماد ${applied.appliedAmount} ج.م وتحديث ${applied.updatedRecordId}!`,
                show_alert: false,
              });
              if (cb.message?.chat?.id && cb.message?.message_id) {
                await telegramApi('editMessageText', {
                  chat_id: cb.message.chat.id,
                  message_id: cb.message.message_id,
                  text: `${cb.message.text || ''}\n\n━━━━━━━━━━━━━━━━━\n⚡ <b>تم اعتماد مبلغ الإيصال (${applied.appliedAmount.toLocaleString('en-US')} ج.م) وتحديث السجل <code>${escapeTelegramHtml(applied.updatedRecordId)}</code> بنجاح ✅</b>`,
                  parse_mode: 'HTML',
                  reply_markup: { inline_keyboard: [] },
                });
              }
            } catch (err) {
              await telegramApi('answerCallbackQuery', {
                callback_query_id: cb.id,
                text: err instanceof Error ? err.message.slice(0, 180) : 'تعذر اعتماد المبلغ',
                show_alert: true,
              });
            }
            continue;
          }

          const actor = cb.from?.first_name || cb.from?.username || 'المدير';
          const chatIdStr = String(cb.message?.chat?.id || getPrimaryTelegramChatId());

          // Reject WITH Reason flow ("📝 رفض مع سبب (تعلّم)")
          if (action === 'rejr') {
            const pendingMap = await getHitlPendingMap();
            const item = pendingMap[targetId];
            if (!item || item.status !== 'pending') {
              await telegramApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'تم البت في هذه البطاقة مسبقاً', show_alert: false });
              continue;
            }
            // Open awaiting-reason slot immediately so owner can EITHER click a quick reason OR type directly!
            const awaitingMap = await readStore<Record<string, AwaitingReasonEntry>>(KEY_AWAITING_REASON, {});
            awaitingMap[chatIdStr] = {
              approvalId: targetId,
              chatId: chatIdStr,
              requestedBy: actor,
              requestedAt: new Date().toISOString(),
            };
            await writeStore(KEY_AWAITING_REASON, awaitingMap);

            if (item.kind === 'order_pricing_mismatch' && cb.message?.message_id) {
              await telegramApi('editMessageReplyMarkup', {
                chat_id: chatIdStr,
                message_id: cb.message.message_id,
                reply_markup: buildPricingReasonKeyboard(targetId),
              });
              await telegramApi('answerCallbackQuery', {
                callback_query_id: cb.id,
                text: 'اختر سبباً سريعاً أو اكتب السبب مباشرة في رسالة الآن ✍️',
                show_alert: false,
              });
            } else {
              await telegramApi('answerCallbackQuery', {
                callback_query_id: cb.id,
                text: 'اكتب سبب الرفض الآن في رسالة واحدة هنا ✍️',
                show_alert: false,
              });
              await telegramApi('sendMessage', {
                chat_id: chatIdStr,
                text:
                  `✍️ <b>اكتب سبب رفض البطاقة <code>${escapeTelegramHtml(targetId)}</code> الآن في رسالة واحدة:</b>\n` +
                  `<i>(مثال: "العميل ده خصمه 7%" أو "تبع الموزع حلمي" أو "شحن 150 جنيه" أو "الرسالة دي طبيعية لأن...")</i>\n` +
                  `🧠 سأحلل السبب وأحفظه كقاعدة دائمة تلقائياً.`,
                parse_mode: 'HTML',
              });
            }
            continue;
          }

          if (action === 'wrsn') {
            const awaitingMap = await readStore<Record<string, AwaitingReasonEntry>>(KEY_AWAITING_REASON, {});
            awaitingMap[chatIdStr] = {
              approvalId: targetId,
              chatId: chatIdStr,
              requestedBy: actor,
              requestedAt: new Date().toISOString(),
            };
            await writeStore(KEY_AWAITING_REASON, awaitingMap);
            await telegramApi('answerCallbackQuery', {
              callback_query_id: cb.id,
              text: 'اكتب السبب المخصص الآن في رسالة ✍️',
              show_alert: false,
            });
            await telegramApi('sendMessage', {
              chat_id: chatIdStr,
              text:
                `✍️ <b>اكتب السبب المخصص للبطاقة <code>${escapeTelegramHtml(targetId)}</code> الآن:</b>\n` +
                `<i>أمثلة يتعلمها البوت فوراً:</i>\n` +
                `• <code>خصم العميل 7%</code>\n` +
                `• <code>العميل تبع الموزع أحمد عادل النمر</code>\n` +
                `• <code>شحن 150 جنيه</code>\n` +
                `• <code>دفع عربون كاش في المكتب</code>`,
              parse_mode: 'HTML',
            });
            continue;
          }

          if (action === 'back') {
            if (cb.message?.message_id) {
              await telegramApi('editMessageReplyMarkup', {
                chat_id: chatIdStr,
                message_id: cb.message.message_id,
                reply_markup: buildDefaultCardKeyboard(targetId),
              });
            }
            await telegramApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'تم الرجوع', show_alert: false });
            continue;
          }

          if (action === 'qrsn') {
            const pendingMap = await getHitlPendingMap();
            const item = pendingMap[targetId];
            let presetReason = '';
            if (extra === 'discount') {
              const gross = item?.metadata?.expectedCollection && item?.metadata?.actualCollection
                ? ''
                : '';
              void gross;
              presetReason = `خصم استثنائي أو شريحة خاصة للعميل (${item?.metadata?.customerName || 'العميل'})`;
            } else if (extra === 'deposit') {
              presetReason = `تم خصم عربون/تحويل مسبق للعميل (${item?.metadata?.customerName || 'العميل'})`;
            } else if (extra === 'oldbal') {
              presetReason = `التحصيل يشمل رصيد/حساب قديم أو مصاريف شحن (${item?.metadata?.diff ?? ''} ج.م)`;
            } else if (extra === 'dist') {
              // Ask owner which distributor in 1 line!
              const awaitingMap = await readStore<Record<string, AwaitingReasonEntry>>(KEY_AWAITING_REASON, {});
              awaitingMap[chatIdStr] = {
                approvalId: targetId,
                chatId: chatIdStr,
                requestedBy: actor,
                requestedAt: new Date().toISOString(),
              };
              await writeStore(KEY_AWAITING_REASON, awaitingMap);
              await telegramApi('answerCallbackQuery', {
                callback_query_id: cb.id,
                text: 'اكتب اسم الموزع الآن (مثلاً: تبع حلمي أو تبع النمر) ✍️',
                show_alert: false,
              });
              await telegramApi('sendMessage', {
                chat_id: chatIdStr,
                text: `👥 <b>العميل (${escapeTelegramHtml(item?.metadata?.customerName || '')}) تابع لأي موزع؟</b>\nاكتب اسمه في رسالة الآن (مثال: <code>تبع حلمي</code> أو <code>تبع أحمد عادل النمر</code>) وسأربطه تلقائياً في الإعدادات!`,
                parse_mode: 'HTML',
              });
              continue;
            }
            if (presetReason) {
              const result = await decidePendingApproval(targetId, 'rej', actor, sendWaFn, presetReason);
              await telegramApi('answerCallbackQuery', {
                callback_query_id: cb.id,
                text: result.message.slice(0, 190),
                show_alert: false,
              });
            }
            continue;
          }

          if (!['apr', 'rej', 'ign'].includes(action)) continue;

          try {
            const result = await decidePendingApproval(targetId, action as 'apr' | 'rej' | 'ign', actor, sendWaFn);
            await telegramApi('answerCallbackQuery', {
              callback_query_id: cb.id,
              text: result.message.slice(0, 190),
              show_alert: false,
            });
          } catch (err) {
            logger.error({ err, targetId, action }, 'Failed processing Telegram HITL button');
            await telegramApi('answerCallbackQuery', {
              callback_query_id: cb.id,
              text: 'حدث خطأ أثناء تنفيذ القرار، حاول مرة أخرى',
              show_alert: true,
            });
          }
        }
      } catch (err) {
        logger.debug({ err }, 'Telegram callback poller transient retry');
        await new Promise((r) => setTimeout(r, 4000));
      }
    }
  };

  void pollOnce();
}
