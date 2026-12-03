const express = require('express');
const cors = require('cors');
const path = require('path');
const xlsx = require('xlsx');
const bot = require('./bot');
const storage = require('./storage');
const erpSync = require('./erp-sync');
const auditEngine = require('./audit-engine');
const visionAudit = require('./vision-audit');
const { parseOrder } = require('./parser');
const { parseTransfer, parseUnifiedTransfer, parseExportedChat } = require('./transfers-parser');

// Global error handlers
process.on('uncaughtException', (err) => {
  console.warn('⚠️ Warning: Caught exception (kept server running):', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.warn('⚠️ Warning: Unhandled rejection:', reason);
});

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// 1. WhatsApp Status
app.get('/api/status', (req, res) => {
  const config = storage.getConfig();
  res.json({
    status: bot.status,
    qrDataUrl: bot.qrDataUrl,
    userProfile: bot.userProfile,
    ordersGroupName: config.ordersGroupName,
    ordersGroupId: config.ordersGroupId,
    transfersGroupName: config.transfersGroupName,
    transfersGroupId: config.transfersGroupId,
  });
});

// Reconnect
app.post('/api/reconnect', async (req, res) => {
  try {
    bot.init();
    res.json({ success: true, message: 'Reconnection triggered' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Pair via phone number
app.post('/api/pair-code', async (req, res) => {
  try {
    const { phoneNumber } = req.body;
    if (!phoneNumber) return res.status(400).json({ error: 'برجاء إدخال رقم الهاتف' });
    const code = await bot.requestPairingCode(phoneNumber);
    res.json({ success: true, code });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Groups list
app.get('/api/groups', async (req, res) => {
  try {
    const groups = await bot.refreshChats();
    res.json(groups);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// ADVANCED SETTINGS & BOT CONTROL CENTER
// ==========================================
app.get('/api/settings', (req, res) => {
  try {
    const config = storage.getConfig();
    const groups = storage.getGroups();
    res.json({
      config,
      botStatus: bot.status,
      userProfile: bot.userProfile,
      groups
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/settings', (req, res) => {
  try {
    const updated = storage.saveConfig(req.body);
    res.json({ success: true, message: 'تم حفظ الإعدادات بنجاح', config: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/bot/toggle-replies', (req, res) => {
  try {
    const config = storage.getConfig();
    const nextState = !(config.enableBotReplies !== false);
    const updated = storage.saveConfig({ enableBotReplies: nextState });
    res.json({
      success: true,
      enableBotReplies: updated.enableBotReplies,
      message: updated.enableBotReplies ? 'تم تشغيل ردود البوت التلقائية' : 'تم تعطيل ردود البوت (وضع المراقبة الصامت)'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/bot/logout', async (req, res) => {
  try {
    const result = await bot.logout();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/bot/restart', async (req, res) => {
  try {
    const result = await bot.restart();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/bot/test-message', async (req, res) => {
  try {
    const { targetJid, text } = req.body;
    const result = await bot.sendTestMessage(targetJid, text);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ==========================================
// ORDERS ENDPOINTS (طلبيات وسط الدلتا)
// ==========================================
app.get('/api/orders', (req, res) => {
  const { status, search } = req.query;
  let orders = storage.getOrders();

  if (status && status !== 'الكل') {
    orders = orders.filter(o => o.status === status);
  }

  if (search) {
    const q = search.toLowerCase();
    orders = orders.filter(o =>
      (o.customerName && o.customerName.toLowerCase().includes(q)) ||
      (o.phone && o.phone.includes(q)) ||
      (o.address && o.address.toLowerCase().includes(q)) ||
      (o.items && o.items.some(i => i.raw && i.raw.toLowerCase().includes(q)))
    );
  }

  res.json(orders);
});

app.put('/api/orders/:id', (req, res) => {
  const updated = storage.updateOrder(req.params.id, req.body);
  if (!updated) return res.status(404).json({ error: 'Order not found' });
  res.json(updated);
});

app.delete('/api/orders/:id', (req, res) => {
  storage.deleteOrder(req.params.id);
  res.json({ success: true });
});

app.get('/api/stats', (req, res) => {
  res.json(storage.getOrderStats());
});

app.post('/api/sync-history', async (req, res) => {
  const { startDate, limit } = req.body;
  try {
    const result = await bot.syncHistory(startDate, limit || 1000);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Orders Excel Export
app.all('/api/export-excel', (req, res) => {
  let orders = storage.getOrders();
  const filterIds = (req.body && req.body.ids) || (req.query.ids && req.query.ids.split(','));

  if (Array.isArray(filterIds) && filterIds.length > 0) {
    const idSet = new Set(filterIds);
    orders = orders.filter(o => idSet.has(o.id));
  }

  const rows = orders.map(o => ({
    'رقم الطلب': o.id,
    'تاريخ الرسالة': o.messageDate || (o.messageTimestamp ? new Date(o.messageTimestamp).toLocaleDateString('ar-EG') : '-'),
    'وقت الرسالة': o.messageTime || (o.messageTimestamp ? new Date(o.messageTimestamp).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }) : '-'),
    'هل تم التعديل': o.isEdited ? `نعم (${o.editedAt || ''})` : 'لا',
    'تاريخ التنفيذ المطلوب': o.orderDate || '-',
    'اسم العميل / المحل': o.customerName || '-',
    'رقم الهاتف': o.phone || '-',
    'العنوان': o.address || '-',
    'تعليمات الشحن والتوصيل': (o.shippingNotes || []).join(' | ') || '-',
    'الأصناف والمواصفات': (o.items || []).map(i => i.raw || `${i.quantity} ${i.description}`).join(' | '),
    'الوزن': o.weight || '-',
    'نوع الحصوة': o.texture || '-',
    'الهدايا والكتالوجات': (o.gifts || []).join(' | ') || '-',
    'مبلغ التحصيل (ج.م)': o.collectionAmount || 0,
    'حالة الطلب': o.status,
    'ملاحظات إضافية': (o.notes || []).join(' | ') || '-',
    'مرسل الرسالة': o.senderName || o.sender
  }));

  const worksheet = xlsx.utils.json_to_sheet(rows);
  const workbook = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(workbook, worksheet, 'طلبات التوريد');

  const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', 'attachment; filename="orders-report.xlsx"');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buffer);
});

// ==========================================
// TRANSFERS ENDPOINTS (تحويلات وسط الدلتا)
// ==========================================
app.get('/api/transfers', (req, res) => {
  res.json(storage.getTransfers());
});

app.put('/api/transfers/:id', (req, res) => {
  const updated = storage.updateTransfer(req.params.id, req.body);
  if (!updated) return res.status(404).json({ error: 'Transfer not found' });
  res.json(updated);
});

app.delete('/api/transfers/:id', (req, res) => {
  storage.deleteTransfer(req.params.id);
  res.json({ success: true });
});

app.get('/api/transfers/stats', (req, res) => {
  res.json(storage.getTransferStats());
});

app.post('/api/sync-transfers-history', async (req, res) => {
  const { startDate, limit } = req.body;
  try {
    const result = await bot.syncTransfersHistory(startDate, limit || 1000);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Import Chat / Bulk Transfers Extraction
app.post('/api/transfers/import-chat', (req, res) => {
  try {
    const { text } = req.body;
    if (!text || !text.trim()) {
      return res.status(400).json({ error: 'لم يتم إرسال أي نص للتفريغ' });
    }

    const messages = parseExportedChat(text);
    const saved = [];
    const skipped = [];

    const now = new Date();
    const defaultDate = `${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
    const defaultTime = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });

    for (const msg of messages) {
      const body = msg.body;
      if (!body || body.trim().length < 5) continue;

      let parsed = parseUnifiedTransfer(body);
      if (!parsed.isValid) {
        const leg = parseTransfer(body);
        if (leg.customerName && leg.amount) {
          parsed = {
            ...leg,
            isValid: true,
            isOutflow: false,
            movementType: 'وارد'
          };
        }
      }

      if (parsed.isValid) {
        const finalDate = msg.dateStr || defaultDate;
        const finalTime = msg.timeStr || defaultTime;
        if (parsed.isOutflow) {
          const rec = storage.saveOutflow({
            date: finalDate,
            time: finalTime,
            type: `صادر (${parsed.method})`,
            beneficiary: parsed.beneficiary,
            amount: parsed.amount,
            channel: parsed.channel || parsed.method,
            sender: msg.sender || 'استيراد شات',
            notes: parsed.statement || body
          });
          saved.push({ id: rec.id, type: 'منصرف', amount: rec.amount, name: rec.beneficiary });
        } else {
          const rec = storage.saveTransfer({
            ...parsed,
            sender: msg.sender || 'استيراد شات',
            senderName: msg.sender || 'استيراد شات',
            groupName: 'تحويلات وسط الدلتا',
            messageDate: finalDate,
            messageTime: finalTime,
            status: 'معتمد'
          });
          saved.push({ id: rec.id, type: 'تحويل وارد', amount: rec.amount, name: rec.customerName });
        }
      } else {
        skipped.push({ sender: msg.sender, body: body.slice(0, 50) });
      }
    }

    res.json({
      success: true,
      count: saved.length,
      saved,
      skippedCount: skipped.length,
      message: `تم تفريغ وحفظ ${saved.length} حركة مالية بنجاح!`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Transfers Excel Export
app.all('/api/export-transfers-excel', (req, res) => {
  let transfers = storage.getTransfers();
  const filterIds = (req.body && req.body.ids) || (req.query.ids && req.query.ids.split(','));

  if (Array.isArray(filterIds) && filterIds.length > 0) {
    const idSet = new Set(filterIds);
    transfers = transfers.filter(t => idSet.has(t.id));
  }

  const rows = transfers.map(t => ({
    'رقم التحويل': t.id,
    'تاريخ الرسالة': t.messageDate || (t.messageTimestamp ? new Date(t.messageTimestamp).toLocaleDateString('ar-EG') : '-'),
    'وقت الرسالة': t.messageTime || (t.messageTimestamp ? new Date(t.messageTimestamp).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }) : '-'),
    'هل تم التعديل': t.isEdited ? `نعم (${t.editedAt || ''})` : 'لا',
    'اسم العميل / المحوّل': t.customerName || '-',
    'مبلغ التحويل (ج.م)': t.amount || 0,
    'طريقة التحويل': t.method || '-',
    'الحساب المستلم': t.recipient || '-',
    'الغرض / البيان': t.purpose || '-',
    'الحالة': t.status || 'معتمد',
    'إيصال مرفق (صورة)': t.hasMedia ? 'نعم (يوجد إيصال)' : 'لا',
    'مرسل التحويل': t.senderName || t.sender
  }));

  const worksheet = xlsx.utils.json_to_sheet(rows);
  const workbook = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(workbook, worksheet, 'التحويلات المالية');

  const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', 'attachment; filename="transfers-report.xlsx"');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buffer);
});

// ==========================================
// RECONCILIATION ENDPOINT (المطابقة والتسوية)
// ==========================================
app.get('/api/reconciliation', (req, res) => {
  const period = req.query.period === 'november' ? 'november' : 'december';
  res.json(storage.getReconciliation(period));
});

app.post('/api/reconciliation/snapshot-erp', async (req, res) => {
  try {
    await erpSync.syncFromERP();
    const snapshot = storage.snapshotMonth12OpeningFromERP();
    res.json({
      success: true,
      lockedAt: snapshot.lockedAt,
      customersCount: Object.keys(snapshot.balances || {}).length
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// CROSS-AUDIT RADAR (رادار التدقيق والمطابقة)
// ==========================================
app.get('/api/audit', (req, res) => {
  try {
    const from = (req.query.from || '').trim() || '2026-11-01';
    const to = (req.query.to || '').trim();
    const result = auditEngine.runCrossAudit(from, to);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/audit/sync-statuses', (req, res) => {
  try {
    const from = ((req.body && req.body.from) || req.query.from || '').trim() || '2026-11-01';
    const to = ((req.body && req.body.to) || req.query.to || '').trim();
    const result = auditEngine.syncOrderStatusesFromAudit(from, to);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// GEMINI VISION RECEIPT AUDITS (PRIVATE)
// ==========================================
app.use('/api/receipts', express.static(storage.getReceiptsDir()));

app.get('/api/receipt-audits', (req, res) => {
  res.json({
    configured: visionAudit.isConfigured(),
    audits: storage.getReceiptAudits()
  });
});

app.post('/api/receipt-audits/:id/resolve', (req, res) => {
  const updated = storage.updateReceiptAudit(req.params.id, {
    resolved: true,
    resolvedNote: (req.body && req.body.note) || 'تمت المراجعة'
  });
  if (!updated) return res.status(404).json({ error: 'Audit record not found' });
  res.json({ success: true, audit: updated });
});

app.post('/api/receipt-audits/scan-recent', async (req, res) => {
  try {
    const limit = Number(req.body?.limit || req.query?.limit || 2);
    const out = await bot.scanRecentGroupReceipts(limit);
    res.json(out);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/receipt-audits/analyze-upload', async (req, res) => {
  try {
    if (!visionAudit.isConfigured()) {
      return res.status(400).json({ success: false, error: 'GEMINI_API_KEY غير مضبوط في .env' });
    }
    const { imageBase64, mimeType, captionHint, textData } = req.body || {};
    if (!imageBase64) return res.status(400).json({ success: false, error: 'لم يتم إرسال صورة' });
    const cleanB64 = String(imageBase64).replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(cleanB64, 'base64');
    const vision = await visionAudit.analyzeReceiptImage(buffer, mimeType || 'image/jpeg', captionHint || '');
    const existingRef = vision.referenceNumber ? storage.findReceiptAuditByRef(vision.referenceNumber) : null;
    const comparison = visionAudit.compareReceiptWithText(vision, textData || {}, existingRef);
    const imageFile = storage.saveReceiptImage(`manual-${Date.now()}`, buffer, mimeType || 'image/jpeg');
    const saved = storage.saveReceiptAudit({
      linkedRecordType: 'manual_test',
      senderName: 'اختبار يدوي',
      imageFile,
      textData: textData || {},
      vision,
      auditStatus: comparison.auditStatus,
      issues: comparison.issues || []
    });
    res.json({ success: true, audit: saved });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// OUTFLOWS & EXPENSES (المنصرف للمصنع والإكراميات)
// ==========================================
app.get('/api/outflows', (req, res) => {
  res.json(storage.getOutflows());
});

app.post('/api/outflows', (req, res) => {
  const created = storage.saveOutflow(req.body);
  res.status(201).json(created);
});

app.put('/api/outflows/:id', (req, res) => {
  const updated = storage.updateOutflow(req.params.id, req.body);
  if (!updated) return res.status(404).json({ error: 'Outflow record not found' });
  res.json(updated);
});

app.delete('/api/outflows/:id', (req, res) => {
  storage.deleteOutflow(req.params.id);
  res.json({ success: true });
});

app.get('/api/outflows/stats', (req, res) => {
  res.json(storage.getOutflowStats());
});

// Common Messages Log
app.get('/api/messages', (req, res) => {
  res.json(storage.getMessages(100));
});

// ==========================================
// ERP READ-ONLY SYNC (Elharamain Supabase)
// ==========================================
app.get('/api/erp/status', (req, res) => {
  res.json(erpSync.getStatus());
});

app.post('/api/erp/sync', async (req, res) => {
  try {
    const result = await erpSync.syncFromERP();
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/erp/customers', (req, res) => {
  const cache = erpSync.getCache();
  res.json({
    lastSyncAt: cache.lastSyncAt,
    customers: cache.customers || []
  });
});

app.get('/api/erp/products', (req, res) => {
  const cache = erpSync.getCache();
  res.json({
    lastSyncAt: cache.lastSyncAt,
    products: cache.products || []
  });
});

// Start Server
app.listen(PORT, () => {
  console.log(`=======================================================`);
  console.log(`🚀 Unified Order & Transfer ERP Portal: http://localhost:${PORT}`);
  console.log(`=======================================================`);
  bot.init();
  erpSync.syncFromERP()
    .then(r => console.log(`🔗 [ERP READ-ONLY SYNC] Synced ${r.counts.customers} customers, ${r.counts.products} products, ${r.counts.inProgressInvoices} in-progress invoices`))
    .catch(e => console.warn(`⚠️ [ERP SYNC INIT] ${e.message}`));
  setInterval(() => {
    erpSync.syncFromERP().catch(() => {});
  }, 15 * 60 * 1000);
});
