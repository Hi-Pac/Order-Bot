import { env, isErpConfigured, isTelegramConfigured } from '../config/env';
import { findMatchingCustomer, loadErpCache, syncFromERP } from '../lib/erp-client';
import { logger } from '../lib/logger';
import { sendTelegramAlert } from '../lib/notifier';
import { getSettings } from '../lib/supabase';
import { round2, toCairoYMD } from '../parsers/normalize';
import { db } from '../repositories/db';
import { runCrossAudit } from './audit-engine';

const ERP_CONSOLE_URL = 'https://hi-pac.github.io/Elharamain/';

function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function fmtMoney(val: unknown): string {
  const n = Number(val);
  if (!Number.isFinite(n)) return '—';
  return `${round2(n).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} ج.م`;
}

function getCairoParts(now = new Date()): { ymd: string; hour: number; dayNameEn: string; monthStartYmd: string } {
  const ymd = toCairoYMD(now);
  const hourStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Africa/Cairo',
    hour: '2-digit',
    hour12: false,
  }).format(now);
  const dayNameEn = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Africa/Cairo',
    weekday: 'long',
  })
    .format(now)
    .toLowerCase();
  const monthStartYmd = `${ymd.slice(0, 7)}-01`;
  return { ymd, hour: parseInt(hourStr, 10) || 0, dayNameEn, monthStartYmd };
}

export async function buildTodayExecutiveReportHtml(): Promise<string> {
  const { ymd } = getCairoParts();
  if (isErpConfigured()) {
    await syncFromERP().catch(() => {});
  }
  const [report, erpCache] = await Promise.all([
    runCrossAudit(ymd, ymd, false),
    loadErpCache(),
  ]);

  const todayErpInvs = (erpCache.recent_invoices || []).filter(
    (inv) => inv.status !== 'cancelled' && toCairoYMD(inv.date) === ymd
  );
  const todayErpSales = round2(todayErpInvs.reduce((s, i) => s + (Number(i.net_amount) || 0), 0));
  const todayErpCols = (erpCache.collections || []).filter((c) => toCairoYMD(c.date) === ymd);
  const todayErpColTotal = round2(todayErpCols.reduce((s, c) => s + (Number(c.amount) || 0), 0));

  const ordUnres = report.summary.orders.unresolvedIssues || 0;
  const trfUnres = report.summary.transfers.unresolvedIssues || 0;
  const outUnres = report.summary.outflows.unresolvedIssues || 0;
  const totalOpen = ordUnres + trfUnres + outUnres;
  const sc = report.arbitrationScorecard;
  const w = report.summary.wallet;

  return (
    `📊 <b>التقرير التنفيذي اليومي — ${esc(ymd)}</b>\n` +
    `━━━━━━━━━━━━━━━━━\n` +
    `🧾 <b>فواتير الـ ERP اليوم:</b> ${todayErpInvs.length} فاتورة (${fmtMoney(todayErpSales)})\n` +
    `💵 <b>تحصيلات الـ ERP اليوم:</b> ${todayErpCols.length} حركة (${fmtMoney(todayErpColTotal)})\n` +
    `━━━━━━━━━━━━━━━━━\n` +
    `⚖️ <b>نتيجة الرقابة المزدوجة اليوم:</b>\n` +
    `• متطابق تلقائياً: <b>${sc.totalMatched}</b> حركة ✅\n` +
    `• اختلافات مفتوحة: <b>${totalOpen}</b> ${totalOpen === 0 ? '✅' : '🔴'} (طلبيات: ${ordUnres} | تحويلات: ${trfUnres} | منصرف: ${outUnres})\n` +
    `• دقة الـ ERP: <b>${sc.erpAccuracyPct}%</b> | دقة البوت: <b>${sc.botAccuracyPct}%</b>\n` +
    `━━━━━━━━━━━━━━━━━\n` +
    `📱 <b>محفظة المكتب الآن:</b>\n` +
    `• واتساب: <b>${fmtMoney(w.botWalletBalance)}</b>\n` +
    `• الـ ERP: <b>${w.erpLatestWalletBal !== null ? fmtMoney(w.erpLatestWalletBal) : '—'}</b>\n` +
    `• الفرق: <b>${w.walletVariance !== null ? fmtMoney(w.walletVariance) : '—'}</b> ${w.walletVariance !== null && Math.abs(w.walletVariance) <= 10 ? '✅' : '⚠️'}\n` +
    `━━━━━━━━━━━━━━━━━\n` +
    `🔗 <a href="${ERP_CONSOLE_URL}">فتح غرفة التحكيم في الـ ERP</a>`
  );
}

export async function buildDiffExecutiveReportHtml(): Promise<string> {
  const { monthStartYmd, ymd } = getCairoParts();
  const report = await runCrossAudit(monthStartYmd, ymd, false);

  const openItems: Array<{ tag: string; customer: string; ymd: string; status: string; diff: number }> = [];
  for (const r of report.ordersAudit as Array<Record<string, unknown>>) {
    if (r.auditStatus !== 'matched' && !r.isResolved) {
      openItems.push({
        tag: 'طلبية',
        customer: String(r.customerName || '-'),
        ymd: String(r.ymd || ''),
        status: String(r.auditStatus || ''),
        diff: Number(r.diff) || 0,
      });
    }
  }
  for (const r of report.transfersAudit as Array<Record<string, unknown>>) {
    if (r.auditStatus !== 'matched' && !r.isResolved) {
      openItems.push({
        tag: 'تحويل',
        customer: String(r.customerName || '-'),
        ymd: String(r.ymd || ''),
        status: String(r.auditStatus || ''),
        diff: Number(r.diff) || 0,
      });
    }
  }
  for (const r of report.outflowsAudit as Array<Record<string, unknown>>) {
    if (r.auditStatus !== 'matched' && !r.isResolved) {
      openItems.push({
        tag: 'منصرف',
        customer: String(r.customerName || '-'),
        ymd: String(r.ymd || ''),
        status: String(r.auditStatus || ''),
        diff: Number(r.diff) || 0,
      });
    }
  }

  if (!openItems.length) {
    return (
      `✅ <b>لا توجد أي اختلافات مفتوحة خلال الشهر (${esc(monthStartYmd)} ← ${esc(ymd)})!</b>\n` +
      `كل الفواتير والتحويلات والمنصرف متطابقة 100% بين الـ ERP والبوت.`
    );
  }

  const top = openItems.slice(0, 12);
  const lines = top.map(
    (x, i) => `${i + 1}. [${x.tag}] <b>${esc(x.customer)}</b> (${esc(x.ymd)}) — فرق: <code>${fmtMoney(x.diff)}</code>`
  );

  return (
    `🔴 <b>الاختلافات المفتوحة (${openItems.length} حركة — من ${esc(monthStartYmd)}):</b>\n` +
    `━━━━━━━━━━━━━━━━━\n` +
    lines.join('\n') +
    (openItems.length > top.length ? `\n<i>... و ${openItems.length - top.length} اختلافات أخرى</i>` : '') +
    `\n━━━━━━━━━━━━━━━━━\n` +
    `🔗 <a href="${ERP_CONSOLE_URL}">فتح غرفة التحكيم للحسم</a>`
  );
}

export async function buildWalletExecutiveReportHtml(): Promise<string> {
  const { monthStartYmd, ymd } = getCairoParts();
  if (isErpConfigured()) {
    await syncFromERP().catch(() => {});
  }
  const report = await runCrossAudit(monthStartYmd, ymd, false);
  const w = report.summary.wallet;
  const varOk = w.walletVariance !== null && Math.abs(w.walletVariance) <= 10;

  return (
    `📱 <b>تقرير المحفظة ودفعات المصنع (${esc(monthStartYmd)} ← ${esc(ymd)})</b>\n` +
    `━━━━━━━━━━━━━━━━━\n` +
    `• رصيد الافتتاح: ${fmtMoney(w.openingBalance)}\n` +
    `• وارد محفظة المكتب (واتساب): ${fmtMoney(w.botOfficeIn)}\n` +
    `• صادر محفظة المكتب (واتساب): ${fmtMoney(w.botOfficeOut)}\n` +
    `• <b>الرصيد الفعلي (واتساب):</b> ${fmtMoney(w.botWalletBalance)}\n` +
    `• <b>الرصيد الدفتري (ERP):</b> ${w.erpLatestWalletBal !== null ? fmtMoney(w.erpLatestWalletBal) : '—'}\n` +
    `• <b>الفرق:</b> ${w.walletVariance !== null ? fmtMoney(w.walletVariance) : '—'} ${varOk ? '✅' : '⚠️'}\n` +
    `━━━━━━━━━━━━━━━━━\n` +
    `🏭 <b>دفعات المصنع خلال الشهر:</b>\n` +
    `• محفظة (واتساب): ${fmtMoney(w.botFactoryTotal)} | (ERP): ${fmtMoney(w.erpFactoryWallet)}\n` +
    `• بنكي مباشر (واتساب): ${fmtMoney(w.botDirectBankFactory)} | (ERP): ${fmtMoney(w.erpFactoryBank)}\n` +
    `• نقدي للمصنع (ERP): ${fmtMoney(w.erpFactoryCash)}`
  );
}

export async function buildCustomerBalanceReportHtml(queryName: string): Promise<string> {
  const cleanQuery = queryName.trim();
  if (!cleanQuery) {
    return '⚠️ يرجى كتابة اسم العميل بعد الأمر، مثال:\n<code>/balance شركة النور</code>';
  }
  const [erpCache, aliases, orders] = await Promise.all([
    loadErpCache(),
    db.getAuditAliases().catch(() => ({})),
    db.getOrders().catch(() => []),
  ]);

  const cust = findMatchingCustomer(erpCache.customers || [], cleanQuery, '', aliases);
  if (!cust) {
    return `🔍 لم يتم العثور على عميل مطابق للاسم: <b>${esc(cleanQuery)}</b>`;
  }

  const custInvs = (erpCache.recent_invoices || [])
    .filter((i) => i.status !== 'cancelled' && i.customer_id === cust.id)
    .slice(0, 3);
  const custCols = (erpCache.collections || [])
    .filter((c) => c.customer_id === cust.id)
    .slice(0, 3);
  const { ymd } = getCairoParts();
  const todayWaOrders = orders.filter(
    (o) =>
      o.status !== 'ملغي' &&
      toCairoYMD(o.message_ts || o.created_at) === ymd &&
      findMatchingCustomer([cust], o.customer_name, o.phone, aliases)?.id === cust.id
  );

  const invLines = custInvs.length
    ? custInvs.map((i) => `• فاتورة <code>${esc(i.serial || '-')}</code> (${esc(i.date)}): ${fmtMoney(i.net_amount)}`).join('\n')
    : '• لا توجد فواتير حديثة';
  const colLines = custCols.length
    ? custCols.map((c) => `• تحصيل (${esc(c.date)} — ${esc(c.method || '-')}): ${fmtMoney(c.amount)}`).join('\n')
    : '• لا توجد تحصيلات حديثة';

  return (
    `👤 <b>كشف عميل سريع — ${esc(cust.name)}</b>\n` +
    `━━━━━━━━━━━━━━━━━\n` +
    `💰 <b>الرصيد الحالي بالـ ERP:</b> <b>${fmtMoney(cust.current_balance)}</b>\n` +
    `🏷️ <b>نسبة الخصم:</b> ${cust.discount_rate ?? 0}%\n` +
    (cust.phone ? `📞 <b>الهاتف:</b> ${esc(cust.phone)}\n` : '') +
    `━━━━━━━━━━━━━━━━━\n` +
    `🧾 <b>آخر 3 فواتير:</b>\n${invLines}\n\n` +
    `💵 <b>آخر 3 تحصيلات:</b>\n${colLines}` +
    (todayWaOrders.length
      ? `\n\n📦 <b>طلبيات اليوم على الواتساب (${todayWaOrders.length}):</b> ` +
        todayWaOrders.map((o) => fmtMoney(o.collection_amount)).join(' + ')
      : '')
  );
}

/**
 * Handles executive slash commands sent by the authorized owner on Telegram.
 * Returns HTML reply text if handled, or null if not an executive command.
 */
export async function handleTelegramExecutiveCommand(rawText: string, chatId: string): Promise<string | null> {
  const allowedChat = String(env.TELEGRAM_CHAT_ID || '').trim();
  if (!allowedChat || String(chatId).trim() !== allowedChat) return null;

  const text = (rawText || '').trim();
  if (!text.startsWith('/')) return null;

  const [rawCmd, ...rest] = text.split(/\s+/);
  const cmd = rawCmd.toLowerCase().replace(/@.+$/, '');
  const arg = rest.join(' ').trim();

  if (cmd === '/today' || cmd === '/اليوم') {
    return buildTodayExecutiveReportHtml();
  }
  if (cmd === '/diff' || cmd === '/الاختلافات') {
    return buildDiffExecutiveReportHtml();
  }
  if (cmd === '/wallet' || cmd === '/المحفظة') {
    return buildWalletExecutiveReportHtml();
  }
  if (cmd === '/balance' || cmd === '/رصيد') {
    return buildCustomerBalanceReportHtml(arg);
  }
  if (cmd === '/help' || cmd === '/مساعدة' || cmd === '/start') {
    return (
      `🤖 <b>أوامر مركز القيادة التنفيذي — الحرمين ERP</b>\n` +
      `━━━━━━━━━━━━━━━━━\n` +
      `• <code>/today</code> — ملخص مبيعات وتحصيلات وتطابق اليوم\n` +
      `• <code>/diff</code> — قائمة الاختلافات المفتوحة هذا الشهر\n` +
      `• <code>/wallet</code> — مقارنة المحفظة ودفعات المصنع الآن\n` +
      `• <code>/balance اسم العميل</code> — رصيد العميل الرسمي وآخر حركاته\n` +
      `━━━━━━━━━━━━━━━━━\n` +
      `⏰ التقرير اليومي التلقائي يُرسل كل يوم عمل الساعة 6:00 مساءً بتوقيت القاهرة.`
    );
  }
  return null;
}

let digestIntervalStarted = false;

/**
 * Lightweight scheduler checking Cairo time every 5 minutes to send the Daily Closing Executive Digest
 * once per working day at smartRules.dailyDigestHourCairo (default 18:00 Cairo).
 */
export function startDailyExecutiveDigestScheduler(): void {
  if (digestIntervalStarted || !isTelegramConfigured()) return;
  digestIntervalStarted = true;

  const checkAndSend = async () => {
    try {
      const [rules, settings] = await Promise.all([db.getSmartAuditRules(), getSettings()]);
      if (!rules.dailyDigestEnabled) return;

      const { ymd, hour, dayNameEn } = getCairoParts();
      const offDays = (settings.off_days || []).map((d) => String(d).toLowerCase());
      if (offDays.includes(dayNameEn)) return;
      if (hour < rules.dailyDigestHourCairo) return;

      const lastSent = await db.getLastDailyDigestDate();
      if (lastSent === ymd) return;

      const html = await buildTodayExecutiveReportHtml();
      await sendTelegramAlert(html, { dedupeKey: `daily_digest_${ymd}`, cooldownMs: 12 * 60 * 60 * 1000 });
      await db.setLastDailyDigestDate(ymd);
      logger.info({ ymd }, 'Sent Daily Executive Closing Digest to Telegram');
    } catch (err) {
      logger.warn({ err }, 'Daily Executive Digest check warning');
    }
  };

  setInterval(() => {
    void checkAndSend();
  }, 5 * 60 * 1000);
}
