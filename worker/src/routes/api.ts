import express, { NextFunction, Request, Response } from 'express';
import xlsx from 'xlsx';
import { isBotSupabaseConfigured, isErpConfigured, isGeminiConfigured, isTelegramConfigured } from '../config/env';
import { loadErpCache, syncFromERP, verifyErpUserToken } from '../lib/erp-client';
import { sendAuditSummaryTelegramAlert, sendTelegramAlert } from '../lib/notifier';
import { backgroundQueue } from '../lib/queue';
import { getBotSupabase, getSettings, saveSettings } from '../lib/supabase';
import { formatCairoDate, formatCairoTime, normalizeArabicName } from '../parsers/normalize';
import { parseExportedChat, parseLegacyTransfer, parseUnifiedTransfer } from '../parsers/transfer-parser';
import { db } from '../repositories/db';
import {
  ArbitrationActor,
  computeArbitrationScorecard,
  executeArbitrationDecision,
  teachBotFromManagerInput,
} from '../services/arbitration';
import { applyErpAmountToBotOrder, runCrossAudit, syncOrderStatusesFromAudit } from '../services/audit-engine';
import { mergeDistributorSubCustomers } from '../services/distributors';
import {
  decidePendingApproval,
  getHitlDashboardState,
  saveHitlConfig,
  sendTestApprovalCard,
} from '../services/hitl-approval';
import {
  auditOrderPricing,
  deleteLearnedPricingRule,
  getLearnedPricingRules,
} from '../services/order-pricing';
import { getMonthlyReconciliation, snapshotMonthlyOpeningFromERP } from '../services/reconciliation';
import {
  ErpCollectionLookupQuery,
  lookupReceiptCandidatesForCollection,
  matchCollectionsBatchToReceipts,
} from '../services/receipt-lookup';
import { applyReceiptAuditAmount, runVisionAuditPipeline } from '../services/vision-audit';
import { whatsappManager } from '../whatsapp/manager';

interface AuthedRequest extends Request {
  authUser?: ArbitrationActor;
}

export const apiRouter = express.Router();

/**
 * Verifies the caller's Supabase Auth JWT for READ-ONLY receipt lookup/viewing.
 * Accepts:
 *  1) Dedicated Bot Supabase authenticated users
 *  2) Any active authenticated Elharamain ERP user (so accountants/collectors can view WhatsApp transfer proofs)
 */
async function requireErpReadAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!isBotSupabaseConfigured()) {
    res.status(503).json({ error: 'Bot Supabase project is not configured in .env yet' });
    return;
  }
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    res.status(401).json({ error: 'غير مصرح — يرجى تسجيل الدخول أولاً' });
    return;
  }
  try {
    const { data, error } = await getBotSupabase().auth.getUser(token);
    if (!error && data?.user) {
      (req as AuthedRequest).authUser = {
        name: String(data.user.user_metadata?.name || data.user.email || 'Bot Admin'),
        email: String(data.user.email || ''),
        role: 'admin',
        source: 'bot',
      };
      next();
      return;
    }

    if (isErpConfigured()) {
      const erpUser = await verifyErpUserToken(token);
      if (erpUser) {
        (req as AuthedRequest).authUser = {
          name: erpUser.name,
          email: erpUser.email,
          role: erpUser.role,
          source: 'erp',
        };
        next();
        return;
      }
    }

    res.status(401).json({ error: 'جلسة الدخول غير صالحة أو منتهية' });
  } catch {
    res.status(401).json({ error: 'فشل التحقق من جلسة الدخول' });
  }
}

// Short 20s in-memory cache for receipt lookup corpus so ERP Collections pagination is instantaneous
let receiptLookupCorpusCache: {
  expiresAt: number;
  receipts: Awaited<ReturnType<typeof db.getReceiptAudits>>;
  transfers: Awaited<ReturnType<typeof db.getTransfers>>;
  aliases: Awaited<ReturnType<typeof db.getAuditAliases>>;
} | null = null;

async function getReceiptLookupCorpus() {
  if (receiptLookupCorpusCache && receiptLookupCorpusCache.expiresAt > Date.now()) {
    return receiptLookupCorpusCache;
  }
  const [receipts, transfers, aliases] = await Promise.all([
    db.getReceiptAudits(1500),
    db.getTransfers(),
    db.getAuditAliases(),
  ]);
  receiptLookupCorpusCache = {
    expiresAt: Date.now() + 20_000,
    receipts,
    transfers,
    aliases,
  };
  return receiptLookupCorpusCache;
}

// ---------------- READ-ONLY ERP RECEIPT VIEWER ROUTES (Any Active ERP User) ----------------
apiRouter.post('/receipt-audits/match-batch', requireErpReadAuth, async (req, res) => {
  try {
    const rawCols = Array.isArray(req.body?.collections) ? req.body.collections : [];
    const collections: ErpCollectionLookupQuery[] = rawCols.slice(0, 120).map((c: Record<string, unknown>) => ({
      id: String(c?.id || ''),
      date: String(c?.date || ''),
      amount: Number(c?.amount) || 0,
      customerName: String(c?.customerName || c?.customer_name || ''),
      method: String(c?.method || ''),
      invoiceSerial: String(c?.invoiceSerial || c?.invoice_serial || ''),
      notes: String(c?.notes || ''),
    }));
    const { receipts, transfers, aliases } = await getReceiptLookupCorpus();
    const matches = matchCollectionsBatchToReceipts(collections, receipts, transfers, aliases);
    res.json({ success: true, matches, totalReceiptsIndexed: receipts.length });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/receipt-audits/lookup-collection', requireErpReadAuth, async (req, res) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const query: ErpCollectionLookupQuery = {
      id: String(body.id || 'lookup'),
      date: String(body.date || ''),
      amount: Number(body.amount) || 0,
      customerName: String(body.customerName || body.customer_name || ''),
      method: String(body.method || ''),
      invoiceSerial: String(body.invoiceSerial || body.invoice_serial || ''),
      notes: String(body.notes || ''),
    };
    const { receipts, transfers, aliases } = await getReceiptLookupCorpus();
    const result = lookupReceiptCandidatesForCollection(query, receipts, transfers, aliases, {
      maxDayWindow: 5,
      maxCandidates: 6,
    });

    // Attach fresh signed URLs to returned candidates in parallel
    const enrichedCandidates = await Promise.all(
      result.candidates.map(async (cand) => ({
        ...cand,
        signedUrl: cand.storagePath ? await db.createReceiptSignedUrl(cand.storagePath, 3600) : null,
      }))
    );
    const bestMatch = result.bestMatch
      ? enrichedCandidates.find((c) => c.auditId === result.bestMatch?.auditId) || enrichedCandidates[0] || null
      : null;

    res.json({
      success: true,
      collectionId: result.collectionId,
      bestMatch,
      candidates: enrichedCandidates,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.get('/receipt-audits/:id/signed-url', requireErpReadAuth, async (req, res) => {
  try {
    const audit = await db.getReceiptAuditById(String(req.params.id || ''));
    if (!audit?.storage_path) {
      res.status(404).json({ error: 'لا يوجد ملف مرفق لهذا السجل' });
      return;
    }
    const url = await db.createReceiptSignedUrl(audit.storage_path, 3600);
    if (!url) {
      res.status(500).json({ error: 'تعذر إنشاء رابط مؤقت للملف' });
      return;
    }
    res.json({
      url,
      mimeType: audit.mime_type || 'image/jpeg',
      referenceNumber: audit.reference_number || audit.vision?.referenceNumber || '',
      vision: audit.vision || {},
      senderName: audit.sender_name || '',
      date: audit.date || '',
      time: audit.time || '',
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**
 * Verifies the caller's Supabase Auth JWT on every protected API endpoint.
 * Accepts:
 *  1) Dedicated Bot Supabase authenticated users (Order-Bot Dashboard)
 *  2) Active Elharamain ERP Admin/Manager users (ERP Arbitration Console — zero double-login)
 */
async function requireSupabaseAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!isBotSupabaseConfigured()) {
    res.status(503).json({ error: 'Bot Supabase project is not configured in .env yet' });
    return;
  }
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    res.status(401).json({ error: 'غير مصرح — يرجى تسجيل الدخول أولاً' });
    return;
  }
  try {
    const { data, error } = await getBotSupabase().auth.getUser(token);
    if (!error && data?.user) {
      (req as AuthedRequest).authUser = {
        name: String(data.user.user_metadata?.name || data.user.email || 'Bot Admin'),
        email: String(data.user.email || ''),
        role: 'admin',
        source: 'bot',
      };
      next();
      return;
    }

    // Fallback: verify Elharamain ERP Auth JWT + enforce active Admin/Manager RBAC
    if (isErpConfigured()) {
      const erpUser = await verifyErpUserToken(token);
      if (erpUser) {
        if (!erpUser.canArbitrate) {
          res.status(403).json({ error: 'صلاحية الرقابة والتحكيم مخصصة لمدير النظام فقط' });
          return;
        }
        (req as AuthedRequest).authUser = {
          name: erpUser.name,
          email: erpUser.email,
          role: erpUser.role,
          source: 'erp',
        };
        next();
        return;
      }
    }

    res.status(401).json({ error: 'جلسة الدخول غير صالحة أو منتهية' });
  } catch {
    res.status(401).json({ error: 'فشل التحقق من جلسة الدخول' });
  }
}

apiRouter.use(requireSupabaseAuth);

// ---------------- STATUS & BOT CONTROL ----------------
apiRouter.get('/status', async (_req, res) => {
  try {
    const settings = await getSettings();
    res.json({
      status: whatsappManager.status,
      qrDataUrl: whatsappManager.qrDataUrl,
      userProfile: whatsappManager.userProfile,
      lastError: whatsappManager.lastError,
      queue: backgroundQueue.getStats(),
      integrations: {
        supabase: isBotSupabaseConfigured(),
        erp: isErpConfigured(),
        gemini: isGeminiConfigured(),
        telegram: isTelegramConfigured(),
      },
      ordersGroupName: settings.orders_group_name,
      ordersGroupId: settings.orders_group_id,
      transfersGroupName: settings.transfers_group_name,
      transfersGroupId: settings.transfers_group_id,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/pair-code', async (req, res) => {
  try {
    const phoneNumber = String(req.body?.phoneNumber || '').trim();
    if (!phoneNumber) {
      res.status(400).json({ error: 'برجاء إدخال رقم الهاتف' });
      return;
    }
    const code = await whatsappManager.requestPairingCode(phoneNumber);
    res.json({ success: true, code });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.get('/groups', async (_req, res) => {
  try {
    const groups = await whatsappManager.refreshChats();
    res.json(groups);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.get('/settings', async (_req, res) => {
  try {
    const [settings, groups] = await Promise.all([getSettings(true), db.getGroups()]);
    res.json({
      settings,
      botStatus: whatsappManager.status,
      userProfile: whatsappManager.userProfile,
      groups,
      integrations: {
        erp: isErpConfigured(),
        gemini: isGeminiConfigured(),
        telegram: isTelegramConfigured(),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/settings', async (req, res) => {
  try {
    const updated = await saveSettings(req.body || {});
    res.json({ success: true, message: 'تم حفظ الإعدادات بنجاح', settings: updated });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/bot/restart', async (_req, res) => {
  res.json(await whatsappManager.restart());
});

apiRouter.post('/bot/logout', async (_req, res) => {
  res.json(await whatsappManager.logout());
});

apiRouter.post('/bot/test-message', async (req, res) => {
  try {
    const { targetJid, text } = req.body || {};
    res.json(await whatsappManager.sendTestMessage(String(targetJid || ''), String(text || '')));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/bot/test-telegram', async (_req, res) => {
  const result = await sendTelegramAlert('✅ <b>اختبار تنبيهات Telegram</b>\nتم ربط بوت متابعة الطلبيات والتحويلات V2 بنجاح!');
  if (!result.sent) {
    res.status(400).json({ success: false, error: result.reason || 'تعذر الإرسال' });
    return;
  }
  res.json({ success: true, message: 'تم إرسال رسالة الاختبار إلى Telegram بنجاح' });
});

// ---------------- HITL TELEGRAM APPROVAL & ACTIVE LEARNING ----------------
apiRouter.get('/hitl/state', async (_req, res) => {
  try {
    res.json({ success: true, ...(await getHitlDashboardState()) });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/hitl/config', async (req, res) => {
  try {
    const config = await saveHitlConfig({
      requireTelegramApprovalForWarnings:
        req.body?.requireTelegramApprovalForWarnings !== undefined
          ? Boolean(req.body.requireTelegramApprovalForWarnings)
          : undefined,
      approvalTtlHours: req.body?.approvalTtlHours !== undefined ? Number(req.body.approvalTtlHours) : undefined,
    });
    res.json({ success: true, config });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/hitl/decide', async (req, res) => {
  try {
    const id = String(req.body?.id || '').trim();
    const action = String(req.body?.action || '').trim() as 'apr' | 'rej' | 'ign';
    const reason = String(req.body?.reason || '').trim();
    if (!id || !['apr', 'rej', 'ign'].includes(action)) {
      res.status(400).json({ success: false, error: 'id و action (apr/rej/ign) مطلوبان' });
      return;
    }
    const result = await decidePendingApproval(
      id,
      action,
      'لوحة التحكم',
      async (groupId, text, quoteMsgId) => {
        await whatsappManager.sendTestMessage(groupId, text, quoteMsgId);
      },
      reason
    );
    res.json({ success: result.ok, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

// ---------------- ORDER PRICING AUDIT & LEARNED RULES ----------------
apiRouter.get('/pricing/rules', async (_req, res) => {
  try {
    res.json({ success: true, rules: await getLearnedPricingRules() });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.delete('/pricing/rules/:id', async (req, res) => {
  try {
    const deleted = await deleteLearnedPricingRule(req.params.id);
    res.json({ success: deleted });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.get('/pricing/audit/:orderId', async (req, res) => {
  try {
    const order = await db.getOrderById(req.params.orderId);
    if (!order) {
      res.status(404).json({ success: false, error: 'الطلبية غير موجودة' });
      return;
    }
    const [erpCache, transfers, settings, aliasesMap, learnedRules] = await Promise.all([
      loadErpCache(),
      db.getTransfers(),
      getSettings(),
      db.getAuditAliases(),
      getLearnedPricingRules(),
    ]);
    const result = auditOrderPricing({
      order,
      erpCache,
      transfers,
      distributorGroups: settings.distributor_groups || [],
      customerAliases: Object.values(aliasesMap || {}),
      learnedRules,
    });
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/hitl/test-card', async (_req, res) => {
  try {
    const result = await sendTestApprovalCard();
    res.json({
      success: result.sent,
      approvalId: result.approvalId,
      message: result.sent
        ? 'تم إرسال بطاقة موافقة تجريبية إلى Telegram ✅ جرّب الضغط على الأزرار الآن!'
        : 'وضع المراجعة المسبقة متوقف حالياً أو Telegram غير مضبوط',
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/sync-history', async (req, res) => {
  try {
    const result = await whatsappManager.triggerSilentCatchupSync(String(req.body?.startDate || ''));
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ---------------- CHAT BULK IMPORT ----------------
apiRouter.post('/transfers/import-chat', async (req, res) => {
  try {
    const text = String(req.body?.text || '');
    if (!text.trim()) {
      res.status(400).json({ error: 'لم يتم إرسال أي نص للتفريغ' });
      return;
    }

    const messages = parseExportedChat(text);
    const saved: Array<{ id: string; type: string; amount: number; name: string }> = [];
    let skippedCount = 0;

    const now = new Date();
    const defaultDate = formatCairoDate(now);
    const defaultTime = formatCairoTime(now);

    for (const msg of messages) {
      if (!msg.body || msg.body.trim().length < 5) continue;
      let parsed = parseUnifiedTransfer(msg.body);
      if (!parsed.isValid) {
        const leg = parseLegacyTransfer(msg.body);
        if (leg.customerName && leg.amount > 0) {
          parsed = {
            ...parsed,
            isValid: true,
            isOutflow: false,
            movementType: 'وارد',
            customerName: leg.customerName,
            sender: leg.customerName,
            amount: leg.amount,
            method: leg.method,
            recipient: leg.recipient,
            channel: leg.channel,
            accountType: leg.accountType,
            purpose: leg.purpose,
            statement: leg.purpose,
          };
        }
      }

      if (parsed.isValid && parsed.amount > 0) {
        const finalDate = msg.dateStr || defaultDate;
        const finalTime = msg.timeStr || defaultTime;
        if (parsed.isOutflow) {
          const rec = await db.saveOutflow({
            message_ts: now.toISOString(),
            date: finalDate,
            time: finalTime,
            type: `صادر (${parsed.method})`,
            beneficiary: parsed.beneficiary,
            amount: parsed.amount,
            method: parsed.method,
            method_key: parsed.methodKey,
            channel: parsed.channel || parsed.method,
            sender: msg.sender || 'استيراد شات',
            notes: parsed.statement || msg.body,
          });
          saved.push({ id: rec.id, type: 'منصرف', amount: rec.amount, name: rec.beneficiary });
        } else {
          const rec = await db.saveTransfer({
            message_ts: now.toISOString(),
            message_date: finalDate,
            message_time: finalTime,
            sender: msg.sender || 'استيراد شات',
            sender_name: msg.sender || 'استيراد شات',
            group_name: 'تحويلات وسط الدلتا',
            customer_name: parsed.customerName,
            amount: parsed.amount,
            method: parsed.method,
            method_key: parsed.methodKey,
            recipient: parsed.recipient,
            channel: parsed.channel,
            account_type: parsed.accountType,
            purpose: parsed.purpose,
            raw_text: msg.body,
            status: 'معتمد',
          });
          saved.push({ id: rec.id, type: 'تحويل وارد', amount: rec.amount, name: rec.customer_name });
        }
      } else {
        skippedCount++;
      }
    }

    res.json({
      success: true,
      count: saved.length,
      skippedCount,
      saved,
      message: `تم تفريغ وحفظ ${saved.length} حركة مالية بنجاح!`,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ---------------- EXCEL EXPORTS ----------------
apiRouter.post('/export-excel', async (req, res) => {
  try {
    let orders = await db.getOrders();
    const ids = Array.isArray(req.body?.ids) ? (req.body.ids as string[]) : [];
    if (ids.length > 0) {
      const idSet = new Set(ids);
      orders = orders.filter((o) => idSet.has(o.id));
    }

    const rows = orders.map((o) => ({
      'رقم الطلب': o.id,
      'تاريخ الرسالة': o.message_date || '-',
      'وقت الرسالة': o.message_time || '-',
      'تم التعديل': o.is_edited ? `نعم (${o.edited_at || ''})` : 'لا',
      'تاريخ التنفيذ': o.order_date || '-',
      'اسم العميل / المحل': o.customer_name || '-',
      'رقم الهاتف': o.phone || '-',
      العنوان: o.address || '-',
      'تعليمات الشحن': (o.shipping_notes || []).join(' | ') || '-',
      'الأصناف والمواصفات': (o.items || []).map((i) => i.raw || `${i.quantity} ${i.description}`).join(' | '),
      الوزن: o.weight || '-',
      'نوع الحصوة': o.texture || '-',
      'الهدايا والكتالوجات': (o.gifts || []).join(' | ') || '-',
      'مبلغ التحصيل (ج.م)': o.collection_amount || 0,
      'حالة الطلب': o.status,
      'ملاحظات إضافية': (o.notes || []).join(' | ') || '-',
      'مرسل الرسالة': o.sender_name || o.sender,
    }));

    const ws = xlsx.utils.json_to_sheet(rows);
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, 'طلبات التوريد');
    const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', 'attachment; filename="orders-report.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/export-transfers-excel', async (req, res) => {
  try {
    let transfers = await db.getTransfers();
    const ids = Array.isArray(req.body?.ids) ? (req.body.ids as string[]) : [];
    if (ids.length > 0) {
      const idSet = new Set(ids);
      transfers = transfers.filter((t) => idSet.has(t.id));
    }

    const rows = transfers.map((t) => ({
      'رقم التحويل': t.id,
      'تاريخ الرسالة': t.message_date || '-',
      'وقت الرسالة': t.message_time || '-',
      'تم التعديل': t.is_edited ? `نعم (${t.edited_at || ''})` : 'لا',
      'اسم العميل / المحوّل': t.customer_name || '-',
      'مبلغ التحويل (ج.م)': t.amount || 0,
      'طريقة التحويل': t.method || '-',
      'الحساب المستلم': t.recipient || '-',
      'الغرض / البيان': t.purpose || '-',
      الحالة: t.status || 'معتمد',
      'إيصال مرفق': t.has_media ? 'نعم' : 'لا',
      'مرسل التحويل': t.sender_name || t.sender,
    }));

    const ws = xlsx.utils.json_to_sheet(rows);
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, 'التحويلات المالية');
    const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', 'attachment; filename="transfers-report.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ---------------- ERP SYNC, RECONCILIATION & CROSS-AUDIT ----------------
apiRouter.post('/erp/sync', async (_req, res) => {
  try {
    res.json(await syncFromERP());
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.get('/erp/status', async (_req, res) => {
  const cache = await loadErpCache();
  res.json({
    configured: isErpConfigured(),
    lastSyncAt: cache.last_sync_at,
    counts: {
      customers: cache.customers.length,
      products: cache.products.length,
      inProgressInvoices: cache.in_progress_invoices.length,
      recentInvoices: cache.recent_invoices.length,
      collections: cache.collections.length,
    },
  });
});

apiRouter.get('/reconciliation', async (req, res) => {
  try {
    const period = String(req.query.period || '').trim();
    res.json(await getMonthlyReconciliation(period));
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/reconciliation/snapshot-erp', async (req, res) => {
  try {
    const period = String(req.body?.period || req.query.period || '').trim();
    res.json(await snapshotMonthlyOpeningFromERP(period));
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.get('/audit', async (req, res) => {
  try {
    const from = String(req.query.from || '').trim() || '2026-11-01';
    const to = String(req.query.to || '').trim();
    const includeCash = String(req.query.includeCash || '') === 'true';
    const fresh = String(req.query.fresh || '') === 'true';
    if (fresh && isErpConfigured()) {
      await syncFromERP();
    }
    res.json(await runCrossAudit(from, to, includeCash));
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/audit/sync-statuses', async (req, res) => {
  try {
    const from = String(req.body?.from || req.query.from || '').trim() || '2026-11-01';
    const to = String(req.body?.to || req.query.to || '').trim();
    res.json(await syncOrderStatusesFromAudit(from, to));
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/audit/apply-order-amount', async (req, res) => {
  try {
    const { botOrderId, erpAmount, erpStatus } = req.body || {};
    res.json(await applyErpAmountToBotOrder(String(botOrderId || ''), Number(erpAmount || 0), erpStatus ? String(erpStatus) : undefined));
  } catch (err) {
    res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/audit/cancel-order', async (req, res) => {
  try {
    const botOrderId = String(req.body?.botOrderId || '').trim();
    if (!botOrderId) {
      res.status(400).json({ success: false, error: 'botOrderId مطلوب' });
      return;
    }
    const updated = await db.updateOrder(botOrderId, { status: 'ملغي', is_edited: true });
    if (!updated) {
      res.status(404).json({ success: false, error: 'الطلبية غير موجودة' });
      return;
    }
    res.json({ success: true, order: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.get('/audit/aliases', async (_req, res) => {
  try {
    res.json({ success: true, aliases: await db.getAuditAliases() });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/audit/aliases', async (req, res) => {
  try {
    const botName = String(req.body?.botName || '').trim();
    const erpName = String(req.body?.erpName || '').trim();
    const erpId = req.body?.erpId ? String(req.body.erpId) : null;
    const norm = normalizeArabicName(botName);
    if (!norm || !erpName) {
      res.status(400).json({ success: false, error: 'يجب تحديد اسم العميل بالبوت واسمه في الـ ERP' });
      return;
    }
    const aliases = await db.saveAuditAlias(norm, {
      erpId,
      erpName,
      rawBotName: botName,
      createdAt: new Date().toISOString(),
    });
    res.json({ success: true, aliases });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.delete('/audit/aliases', async (req, res) => {
  try {
    const key = String(req.body?.key || req.query.key || '').trim();
    if (!key) {
      res.status(400).json({ success: false, error: 'key مطلوب' });
      return;
    }
    const aliases = await db.deleteAuditAlias(key);
    res.json({ success: true, aliases });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/audit/aliases/bulk', async (req, res) => {
  try {
    const pairs = Array.isArray(req.body?.pairs) ? req.body.pairs : [];
    const nowIso = new Date().toISOString();
    const entries: Array<{ key: string; entry: { erpId: string | null; erpName: string; rawBotName: string; createdAt: string } }> = [];
    for (const p of pairs) {
      const botName = String(p?.botName || '').trim();
      const erpName = String(p?.erpName || '').trim();
      const erpId = p?.erpId ? String(p.erpId) : null;
      const norm = normalizeArabicName(botName);
      if (norm && erpName) {
        entries.push({
          key: norm,
          entry: { erpId, erpName, rawBotName: botName, createdAt: nowIso },
        });
      }
    }
    if (!entries.length) {
      res.status(400).json({ success: false, error: 'لا توجد أزواج صالحة للربط' });
      return;
    }
    const aliases = await db.saveAuditAliasesBulk(entries);
    res.json({ success: true, savedCount: entries.length, aliases });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/audit/resolve', async (req, res) => {
  try {
    const auditKey = String(req.body?.auditKey || '').trim();
    const note = String(req.body?.note || 'تمت المراجعة والتحقق').trim();
    if (!auditKey) {
      res.status(400).json({ success: false, error: 'auditKey مطلوب' });
      return;
    }
    const resolutions = await db.saveAuditResolution(auditKey, note);
    res.json({ success: true, count: Object.keys(resolutions).length });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.delete('/audit/resolve', async (req, res) => {
  try {
    const auditKey = String(req.body?.auditKey || req.query.auditKey || '').trim();
    if (!auditKey) {
      res.status(400).json({ success: false, error: 'auditKey مطلوب' });
      return;
    }
    const resolutions = await db.deleteAuditResolution(auditKey);
    res.json({ success: true, count: Object.keys(resolutions).length });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

// ---------------- NEUTRAL 1-CLICK IGNORE / DISMISS (ZERO FAULT ON ERP OR BOT) ----------------
apiRouter.post('/audit/dismiss', async (req, res) => {
  try {
    const auditKey = String(req.body?.auditKey || '').trim();
    const note = String(req.body?.note || '').trim();
    if (!auditKey) {
      res.status(400).json({ success: false, error: 'auditKey مطلوب' });
      return;
    }
    const actor = (req as AuthedRequest).authUser;
    const dismissed = await db.saveAuditDismissed(auditKey, note, actor?.name || actor?.email || 'Admin');
    res.json({ success: true, count: Object.keys(dismissed).length });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/audit/dismiss-bulk', async (req, res) => {
  try {
    const auditKeys = Array.isArray(req.body?.auditKeys)
      ? (req.body.auditKeys as unknown[]).map((k) => String(k || '').trim()).filter(Boolean)
      : [];
    const note = String(req.body?.note || '').trim();
    if (!auditKeys.length) {
      res.status(400).json({ success: false, error: 'يرجى تحديد عنصر واحد على الأقل للتجاهل' });
      return;
    }
    const actor = (req as AuthedRequest).authUser;
    const dismissed = await db.saveAuditDismissedBulk(auditKeys, note, actor?.name || actor?.email || 'Admin');
    res.json({ success: true, dismissedCount: auditKeys.length, totalDismissed: Object.keys(dismissed).length });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.delete('/audit/dismiss', async (req, res) => {
  try {
    const auditKey = String(req.body?.auditKey || req.query.auditKey || '').trim();
    if (!auditKey) {
      res.status(400).json({ success: false, error: 'auditKey مطلوب' });
      return;
    }
    const dismissed = await db.deleteAuditDismissed(auditKey);
    res.json({ success: true, count: Object.keys(dismissed).length });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

// ---------------- REAL ACTIVE LEARNING (TEACH BOT WITHOUT BLAMING ERP OR BOT) ----------------
apiRouter.post('/audit/teach', async (req, res) => {
  try {
    const actor = (req as AuthedRequest).authUser || {
      name: 'Admin',
      email: '',
      role: 'admin',
      source: 'bot' as const,
    };
    const result = await teachBotFromManagerInput(req.body || {}, actor);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

// ---------------- DUAL-CONTROL ARBITRATION & SCORECARD ----------------
apiRouter.post('/audit/arbitrate', async (req, res) => {
  try {
    const body = req.body || {};
    const verdict = body.verdict;
    const domain = body.domain;
    if (!['erp_wins', 'bot_wins', 'justified_exception'].includes(verdict)) {
      res.status(400).json({ success: false, error: 'verdict يجب أن يكون erp_wins أو bot_wins أو justified_exception' });
      return;
    }
    if (!['order', 'transfer', 'outflow'].includes(domain)) {
      res.status(400).json({ success: false, error: 'domain يجب أن يكون order أو transfer أو outflow' });
      return;
    }
    const actor = (req as AuthedRequest).authUser || {
      name: 'Admin',
      email: '',
      role: 'admin',
      source: 'bot' as const,
    };
    const result = await executeArbitrationDecision(body, actor);
    const decisions = await db.getArbitrationLog();
    res.json({
      ...result,
      scorecard: computeArbitrationScorecard(decisions),
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.get('/audit/arbitration-log', async (req, res) => {
  try {
    const from = String(req.query.from || '').trim();
    const to = String(req.query.to || '').trim();
    let decisions = await db.getArbitrationLog();
    if (from) {
      decisions = decisions.filter((d) => (d.decidedAt || '').slice(0, 10) >= from);
    }
    if (to) {
      decisions = decisions.filter((d) => (d.decidedAt || '').slice(0, 10) <= to);
    }
    res.json({
      success: true,
      decisions,
      scorecard: computeArbitrationScorecard(decisions),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.delete('/audit/arbitrate/:id', async (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!id) {
      res.status(400).json({ success: false, error: 'id مطلوب' });
      return;
    }
    const { removed, items } = await db.deleteArbitrationDecision(id);
    if (!removed) {
      res.status(404).json({ success: false, error: 'قرار التحكيم غير موجود' });
      return;
    }
    if (removed.auditKey) {
      await db.deleteAuditResolution(removed.auditKey).catch(() => {});
    }
    res.json({
      success: true,
      removed,
      scorecard: computeArbitrationScorecard(items),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.get('/audit/smart-rules', async (_req, res) => {
  try {
    res.json({ success: true, rules: await db.getSmartAuditRules() });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.put('/audit/smart-rules', async (req, res) => {
  try {
    const patch = req.body || {};
    const rules = await db.saveSmartAuditRules(patch);
    res.json({ success: true, rules });
  } catch (err) {
    res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/audit/send-daily-digest', async (_req, res) => {
  try {
    const { buildTodayExecutiveReportHtml } = await import('../services/telegram-executive');
    const html = await buildTodayExecutiveReportHtml();
    await sendTelegramAlert(html);
    res.json({ success: true, message: 'تم إرسال التقرير التنفيذي اليومي على تليجرام ✅' });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

// ---------------- DISTRIBUTORS MANAGEMENT (AUTO-DISCOVERY & MANUAL) ----------------
apiRouter.get('/distributors', async (_req, res) => {
  try {
    const settings = await getSettings();
    res.json({ success: true, distributorGroups: settings.distributor_groups || [] });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/distributors/upsert', async (req, res) => {
  try {
    const distributor = String(req.body?.distributor || '').trim();
    const subCustomers = Array.isArray(req.body?.subCustomers)
      ? (req.body.subCustomers as unknown[]).map((s) => String(s || '').trim()).filter(Boolean)
      : req.body?.subCustomer
        ? [String(req.body.subCustomer).trim()].filter(Boolean)
        : [];
    if (!distributor) {
      res.status(400).json({ success: false, error: 'اسم الموزع مطلوب' });
      return;
    }
    const settings = await getSettings();
    const nextGroups = mergeDistributorSubCustomers(settings.distributor_groups || [], distributor, subCustomers);
    const saved = await saveSettings({ distributor_groups: nextGroups });
    res.json({ success: true, distributorGroups: saved.distributor_groups || nextGroups });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.put('/distributors', async (req, res) => {
  try {
    const groups = Array.isArray(req.body?.distributorGroups) ? req.body.distributorGroups : null;
    if (!groups) {
      res.status(400).json({ success: false, error: 'distributorGroups must be an array' });
      return;
    }
    const sanitized = groups
      .map((g: { distributor?: string; subCustomers?: string[] }) => ({
        distributor: String(g?.distributor || '').trim(),
        subCustomers: Array.isArray(g?.subCustomers)
          ? g.subCustomers.map((s) => String(s || '').trim()).filter(Boolean)
          : [],
      }))
      .filter((g: { distributor: string }) => Boolean(g.distributor));
    const saved = await saveSettings({ distributor_groups: sanitized });
    res.json({ success: true, distributorGroups: saved.distributor_groups || sanitized });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/audit/send-telegram-summary', async (req, res) => {
  try {
    const from = String(req.body?.from || '2026-11-01').trim();
    const to = String(req.body?.to || '').trim();
    const includeCash = Boolean(req.body?.includeCash);
    const report = await runCrossAudit(from, to, includeCash);
    const result = await sendAuditSummaryTelegramAlert(report);
    res.json({ success: result.sent, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/audit/export-excel', async (req, res) => {
  try {
    const from = String(req.body?.from || '2026-11-01').trim();
    const to = String(req.body?.to || '').trim();
    const includeCash = Boolean(req.body?.includeCash);
    const onlyIssues = Boolean(req.body?.onlyIssues);
    const report = await runCrossAudit(from, to, includeCash);

    const filterRows = (arr: Array<Record<string, unknown>>) =>
      onlyIssues ? arr.filter((r) => r.auditStatus !== 'matched' && !r.isResolved && !r.isDismissed) : arr;

    const wb = xlsx.utils.book_new();
    const ordSheet = xlsx.utils.json_to_sheet(
      filterRows(report.ordersAudit).map((r) => ({
        الحالة: r.auditStatus,
        التاريخ: r.ymd,
        العميل: r.customerName,
        'كود البوت': r.botId,
        'مبلغ البوت': r.botAmount ?? '-',
        'حالة البوت': r.botStatus,
        'فاتورة ERP': r.erpSerial,
        'مبلغ ERP': r.erpAmount ?? '-',
        'حالة ERP': r.erpStatus,
        الفرق: r.diff,
        'تمت المراجعة': r.isResolved ? `نعم (${r.resolvedNote})` : 'لا',
        الملاحظة: r.note,
      }))
    );
    const trfSheet = xlsx.utils.json_to_sheet(
      filterRows(report.transfersAudit).map((r) => ({
        الحالة: r.auditStatus,
        التاريخ: r.ymd,
        العميل: r.customerName,
        'كود البوت': r.botId,
        'مبلغ البوت': r.botAmount ?? '-',
        'قناة البوت': r.botChannel,
        'تحصيل ERP': r.erpId,
        'مبلغ ERP': r.erpAmount ?? '-',
        'طريقة ERP': r.erpMethod,
        الفرق: r.diff,
        'تمت المراجعة': r.isResolved ? `نعم (${r.resolvedNote})` : 'لا',
        الملاحظة: r.note,
      }))
    );
    const outSheet = xlsx.utils.json_to_sheet(
      filterRows(report.outflowsAudit).map((r) => ({
        الحالة: r.auditStatus,
        التاريخ: r.ymd,
        المستفيد: r.customerName,
        'كود البوت': r.botId,
        'مبلغ البوت': r.botAmount ?? '-',
        'قناة البوت': r.botChannel,
        'سجل ERP': r.erpId,
        'مبلغ ERP': r.erpAmount ?? '-',
        'بيان ERP': r.erpCategory,
        الفرق: r.diff,
        'تمت المراجعة': r.isResolved ? `نعم (${r.resolvedNote})` : 'لا',
        الملاحظة: r.note,
      }))
    );
    xlsx.utils.book_append_sheet(wb, ordSheet, 'تدقيق الطلبيات');
    xlsx.utils.book_append_sheet(wb, trfSheet, 'تدقيق التحويلات');
    xlsx.utils.book_append_sheet(wb, outSheet, 'تدقيق المنصرف والمحفظة');

    const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', 'attachment; filename="cross-audit-report.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ---------------- VISION RECEIPT AUDITS ----------------
apiRouter.post('/receipt-audits/analyze-upload', async (req, res) => {
  try {
    if (!isGeminiConfigured()) {
      res.status(400).json({ success: false, error: 'GEMINI_API_KEY غير مضبوط في .env' });
      return;
    }
    const { imageBase64, mimeType, captionHint, textData } = req.body || {};
    if (!imageBase64) {
      res.status(400).json({ success: false, error: 'لم يتم إرسال صورة' });
      return;
    }
    const cleanB64 = String(imageBase64).replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(cleanB64, 'base64');
    const saved = await runVisionAuditPipeline({
      buffer,
      mimeType: String(mimeType || 'image/jpeg'),
      linkedRecordType: 'manual_test',
      senderName: 'اختبار يدوي',
      captionHint: String(captionHint || ''),
      textData: textData || {},
    });
    res.json({ success: true, audit: saved });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});

apiRouter.post('/receipt-audits/:id/apply', async (req, res) => {
  try {
    const result = await applyReceiptAuditAmount(req.params.id);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
});
