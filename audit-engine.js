const erpSync = require('./erp-sync');
const storage = require('./storage');

function toCairoYMD(dateInput) {
  if (!dateInput) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(dateInput).trim())) {
    return String(dateInput).trim();
  }
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(d);
  const get = t => parts.find(p => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function daysDiff(ymdA, ymdB) {
  if (!ymdA || !ymdB) return 999;
  const a = new Date(`${ymdA}T00:00:00Z`).getTime();
  const b = new Date(`${ymdB}T00:00:00Z`).getTime();
  return Math.round(Math.abs(a - b) / (24 * 60 * 60 * 1000));
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function addDaysYMD(ymd, delta) {
  if (!ymd) return '';
  const d = new Date(`${ymd}T00:00:00Z`);
  if (isNaN(d.getTime())) return ymd;
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

const AMOUNT_TOLERANCE = 10; // الفروق البسيطة حتى 10 جنيه تعتبر مطابقة

// الموزعون والعملاء التابعون لهم (قد تُسجل فواتيرهم في الـ ERP باسم الموزع)
const DISTRIBUTOR_GROUPS = [
  {
    distributor: 'احمد عادل النمر',
    subCustomers: [
      'وليد هندي',
      'حسام صبري',
      'الحاج اسماعيل محمد',
      'اسماعيل محمد',
      'محمد يحيى',
      'محمد يحيي',
      'محمود صبري',
      'عبد الحميد عايد',
      'عبدالحميد عايد'
    ]
  }
];

function findDistributorForCustomer(rawName) {
  const norm = erpSync.normalizeArabicName(rawName);
  if (!norm) return null;
  for (const grp of DISTRIBUTOR_GROUPS) {
    const distNorm = erpSync.normalizeArabicName(grp.distributor);
    if (norm === distNorm) continue;
    const hit = grp.subCustomers.some(sc => {
      const scNorm = erpSync.normalizeArabicName(sc);
      return scNorm && (norm === scNorm || norm.includes(scNorm) || scNorm.includes(norm));
    });
    if (hit) return { distributor: grp.distributor, distNorm };
  }
  return null;
}

function isDistributorCustomer(rawName, distNorm) {
  const norm = erpSync.normalizeArabicName(rawName);
  return norm && (norm === distNorm || norm.includes(distNorm) || distNorm.includes(norm));
}

function runCrossAudit(fromYMD = '2026-11-01', toYMD = '') {
  const todayYMD = toCairoYMD(new Date());
  const from = fromYMD || '2026-11-01';
  const to = toYMD || todayYMD;

  const cache = erpSync.getCache();
  const erpCustomers = cache.customers || [];
  const erpCustById = new Map(erpCustomers.map(c => [c.id, c]));

  const resolveCustomer = (rawName, rawPhone = '', explicitErpId = null) => {
    if (explicitErpId && erpCustById.has(explicitErpId)) {
      const c = erpCustById.get(explicitErpId);
      return { key: `erp:${c.id}`, erpId: c.id, name: c.name, currentBalance: Number(c.current_balance) || 0 };
    }
    const match = erpSync.findMatchingCustomer(rawName, rawPhone);
    if (match) {
      return { key: `erp:${match.id}`, erpId: match.id, name: match.name, currentBalance: Number(match.current_balance) || 0 };
    }
    const norm = erpSync.normalizeArabicName(rawName);
    return { key: `bot:${norm}`, erpId: null, name: rawName || 'غير معروف', currentBalance: null };
  };

  // ==========================================
  // 1. ORDERS (BOT) vs INVOICES (ERP)
  // ==========================================
  const toPlus1 = addDaysYMD(to, 1);

  const botOrders = storage.getOrders()
    .filter(o => o.status !== 'ملغي')
    .map(o => ({ ...o, ymd: toCairoYMD(o.messageTimestamp || o.createdAt) }))
    .filter(o => o.ymd >= from && o.ymd <= to);

  // Include to+1 in matching pool so late-night WhatsApp orders entered next day in ERP are matched
  const erpInvoicesPool = (cache.recentInvoices || [])
    .filter(inv => inv.status !== 'cancelled')
    .map(inv => ({ ...inv, ymd: toCairoYMD(inv.date) }))
    .filter(inv => inv.ymd >= from && inv.ymd <= toPlus1);

  const usedErpInvIds = new Set();
  const unmatchedBotOrders = [];
  const ordersAuditRows = [];

  const buildOrderAuditRow = (bo, cMeta, best, viaDistributor = null) => {
    const botAmt = Number(bo.collectionAmount) || 0;
    const botStatus = bo.status === 'قيد التشغيل' ? 'in_progress' : 'delivered';
    const erpAmt = round2(best.net_amount || 0);
    const erpDeliv = (best.delivery_status || 'delivered') === 'in_progress' ? 'in_progress' : 'delivered';
    const erpStatusLabel = erpDeliv === 'in_progress' ? 'قيد التشغيل' : 'تم التسليم';
    const diff = round2(botAmt - erpAmt);

    let auditStatus = 'matched';
    const notes = [];
    if (Math.abs(diff) > AMOUNT_TOLERANCE) {
      auditStatus = 'amount_mismatch';
      if (cMeta.currentBalance !== null && cMeta.currentBalance < -50 && botAmt < erpAmt) {
        notes.push(`فرق ${diff} ج.م (قد يكون بسبب خصم عربون/رصيد مقدم بالـ ERP)`);
      } else {
        notes.push(`فرق مبلغ بمقدار ${diff} ج.م بين تحصيل البوت وصافي فاتورة الـ ERP`);
      }
    } else if (botStatus !== erpDeliv) {
      auditStatus = 'status_mismatch';
      notes.push(`المبلغ متطابق ولكن الحالة مختلفة (البوت: ${bo.status} / الـ ERP: ${erpStatusLabel})`);
    } else {
      notes.push(diff !== 0 ? `متطابق (فرق تقريب بسيط ${diff} ج.م)` : 'متطابق');
    }

    if (best.ymd > bo.ymd) {
      notes.push(`إدخال اليوم التالي بالـ ERP (${best.ymd})`);
    }
    if (viaDistributor) {
      notes.push(`مطابق عبر الموزع (${viaDistributor})`);
    }

    return {
      auditStatus,
      ymd: bo.ymd,
      customerName: cMeta.name,
      botId: bo.id,
      botDate: bo.messageDate,
      botAmount: botAmt,
      botStatus: bo.status,
      erpSerial: best.serial || best.id,
      erpDate: best.date,
      erpAmount: erpAmt,
      erpStatus: erpStatusLabel,
      diff,
      note: notes.join(' • ')
    };
  };

  // Pass 1: Direct customer match
  botOrders.forEach(bo => {
    const cMeta = resolveCustomer(bo.customerName, bo.phone);
    const botAmt = Number(bo.collectionAmount) || 0;

    const candidates = erpInvoicesPool.filter(inv => {
      if (usedErpInvIds.has(inv.id)) return false;
      const invMeta = resolveCustomer(inv.customer_name, '', inv.customer_id);
      if (invMeta.key !== cMeta.key) return false;
      return daysDiff(bo.ymd, inv.ymd) <= 3;
    });

    if (candidates.length === 0) {
      unmatchedBotOrders.push({ bo, cMeta });
      return;
    }

    candidates.sort((a, b) => {
      const dAmtA = Math.abs((Number(a.net_amount) || 0) - botAmt);
      const dAmtB = Math.abs((Number(b.net_amount) || 0) - botAmt);
      const tolA = dAmtA <= AMOUNT_TOLERANCE ? 0 : 1;
      const tolB = dAmtB <= AMOUNT_TOLERANCE ? 0 : 1;
      if (tolA !== tolB) return tolA - tolB;
      const dDay = daysDiff(bo.ymd, a.ymd) - daysDiff(bo.ymd, b.ymd);
      if (dDay !== 0) return dDay;
      return dAmtA - dAmtB;
    });

    const best = candidates[0];
    usedErpInvIds.add(best.id);
    ordersAuditRows.push(buildOrderAuditRow(bo, cMeta, best, null));
  });

  // Pass 2: Distributor fallback (e.g. أحمد عادل النمر sub-customers)
  unmatchedBotOrders.forEach(({ bo, cMeta }) => {
    const botAmt = Number(bo.collectionAmount) || 0;
    const distInfo = findDistributorForCustomer(cMeta.name) || findDistributorForCustomer(bo.customerName);

    if (distInfo) {
      const distCandidates = erpInvoicesPool.filter(inv => {
        if (usedErpInvIds.has(inv.id)) return false;
        const invMeta = resolveCustomer(inv.customer_name, '', inv.customer_id);
        if (!isDistributorCustomer(invMeta.name, distInfo.distNorm)) return false;
        if (daysDiff(bo.ymd, inv.ymd) > 2) return false;
        return Math.abs((Number(inv.net_amount) || 0) - botAmt) <= AMOUNT_TOLERANCE;
      });

      if (distCandidates.length > 0) {
        distCandidates.sort((a, b) => {
          const dDay = daysDiff(bo.ymd, a.ymd) - daysDiff(bo.ymd, b.ymd);
          if (dDay !== 0) return dDay;
          return Math.abs((Number(a.net_amount) || 0) - botAmt) - Math.abs((Number(b.net_amount) || 0) - botAmt);
        });
        const best = distCandidates[0];
        usedErpInvIds.add(best.id);
        ordersAuditRows.push(buildOrderAuditRow(bo, cMeta, best, distInfo.distributor));
        return;
      }
    }

    ordersAuditRows.push({
      auditStatus: 'missing_in_erp',
      ymd: bo.ymd,
      customerName: cMeta.name,
      botId: bo.id,
      botDate: bo.messageDate,
      botAmount: botAmt,
      botStatus: bo.status,
      erpSerial: '-',
      erpDate: '-',
      erpAmount: null,
      erpStatus: '-',
      diff: botAmt,
      note: distInfo
        ? `طلبية موجودة على الواتساب (تابع للموزع ${distInfo.distributor}) ولم يُعثر على فاتورة مطابقة بالـ ERP`
        : 'طلبية موجودة على الواتساب ولم تُسجل كفاتورة في الـ ERP'
    });
  });

  // Unmatched ERP invoices (only within requested [from, to] range)
  erpInvoicesPool.forEach(inv => {
    if (inv.ymd < from || inv.ymd > to) return;
    if (usedErpInvIds.has(inv.id)) return;
    const invMeta = resolveCustomer(inv.customer_name, '', inv.customer_id);
    const erpDeliv = (inv.delivery_status || 'delivered') === 'in_progress' ? 'قيد التشغيل' : 'تم التسليم';
    const isDist = DISTRIBUTOR_GROUPS.some(g => isDistributorCustomer(invMeta.name, erpSync.normalizeArabicName(g.distributor)));
    ordersAuditRows.push({
      auditStatus: 'missing_in_bot',
      ymd: inv.ymd,
      customerName: invMeta.name,
      botId: '-',
      botDate: '-',
      botAmount: null,
      botStatus: '-',
      erpSerial: inv.serial || inv.id,
      erpDate: inv.date,
      erpAmount: round2(inv.net_amount || 0),
      erpStatus: erpDeliv,
      diff: -round2(inv.net_amount || 0),
      note: isDist
        ? 'فاتورة مسجلة باسم الموزع في الـ ERP — قد تخص أحد عملائه ولم تتطابق تلقائياً'
        : 'فاتورة مسجلة في الـ ERP ولم تُرصد في طلبيات البوت خلال الفترة'
    });
  });

  ordersAuditRows.sort((a, b) => (b.ymd || '').localeCompare(a.ymd || ''));

  // ==========================================
  // 2. TRANSFERS (BOT) vs COLLECTIONS (ERP)
  // ==========================================
  const allBotTransfers = storage.getTransfers()
    .filter(t => {
      const cn = (t.customerName || '').trim();
      return cn && !cn.includes('أبو العز') && !cn.includes('ابو العز') && !cn.includes('محمد عادل');
    })
    .map(t => ({ ...t, ymd: toCairoYMD(t.messageTimestamp || t.createdAt) }))
    .filter(t => t.ymd >= from && t.ymd <= to);

  const erpCollectionsPool = (cache.collections || [])
    .map(col => ({ ...col, ymd: toCairoYMD(col.date) }))
    .filter(col => col.ymd >= from && col.ymd <= toPlus1);

  const usedColIds = new Set();
  const unmatchedBotTransfers = [];
  const transfersAuditRows = [];

  const buildTransferRow = (bt, cMeta, best, viaDistributor = null) => {
    const botAmt = round2(bt.amount || 0);
    const erpAmt = round2(best.amount || 0);
    const diff = round2(botAmt - erpAmt);
    const isMatched = Math.abs(diff) <= AMOUNT_TOLERANCE;
    const notes = [];
    if (isMatched) {
      notes.push(diff !== 0 ? `متطابق (فرق تقريب بسيط ${diff} ج.م)` : 'متطابق');
    } else {
      notes.push(`فرق مبلغ ${diff} ج.م بين تحصيل الواتساب والـ ERP`);
    }
    if (best.ymd > bt.ymd) notes.push(`إدخال اليوم التالي بالـ ERP (${best.ymd})`);
    if (viaDistributor) notes.push(`مطابق عبر الموزع (${viaDistributor})`);

    return {
      auditStatus: isMatched ? 'matched' : 'amount_mismatch',
      ymd: bt.ymd,
      customerName: cMeta.name,
      botId: bt.id,
      botDate: bt.messageDate,
      botAmount: botAmt,
      botChannel: bt.recipient || bt.method,
      erpId: best.invoice_serial || best.id.slice(0, 8),
      erpDate: best.date,
      erpAmount: erpAmt,
      erpMethod: best.method || '-',
      diff,
      note: notes.join(' • ')
    };
  };

  allBotTransfers.forEach(bt => {
    const cMeta = resolveCustomer(bt.customerName, '');
    const botAmt = round2(bt.amount || 0);

    const candidates = erpCollectionsPool.filter(col => {
      if (usedColIds.has(col.id)) return false;
      const colMeta = resolveCustomer(col.customer_name, '', col.customer_id);
      if (colMeta.key !== cMeta.key) return false;
      return daysDiff(bt.ymd, col.ymd) <= 3;
    });

    if (candidates.length === 0) {
      unmatchedBotTransfers.push({ bt, cMeta });
      return;
    }

    candidates.sort((a, b) => {
      const dAmtA = Math.abs((Number(a.amount) || 0) - botAmt);
      const dAmtB = Math.abs((Number(b.amount) || 0) - botAmt);
      const tolA = dAmtA <= AMOUNT_TOLERANCE ? 0 : 1;
      const tolB = dAmtB <= AMOUNT_TOLERANCE ? 0 : 1;
      if (tolA !== tolB) return tolA - tolB;
      const dDay = daysDiff(bt.ymd, a.ymd) - daysDiff(bt.ymd, b.ymd);
      if (dDay !== 0) return dDay;
      return dAmtA - dAmtB;
    });
    const best = candidates[0];
    usedColIds.add(best.id);
    transfersAuditRows.push(buildTransferRow(bt, cMeta, best, null));
  });

  unmatchedBotTransfers.forEach(({ bt, cMeta }) => {
    const botAmt = round2(bt.amount || 0);
    const distInfo = findDistributorForCustomer(cMeta.name) || findDistributorForCustomer(bt.customerName);

    if (distInfo) {
      const distCols = erpCollectionsPool.filter(col => {
        if (usedColIds.has(col.id)) return false;
        const colMeta = resolveCustomer(col.customer_name, '', col.customer_id);
        if (!isDistributorCustomer(colMeta.name, distInfo.distNorm)) return false;
        if (daysDiff(bt.ymd, col.ymd) > 2) return false;
        return Math.abs((Number(col.amount) || 0) - botAmt) <= AMOUNT_TOLERANCE;
      });
      if (distCols.length > 0) {
        distCols.sort((a, b) => daysDiff(bt.ymd, a.ymd) - daysDiff(bt.ymd, b.ymd));
        const best = distCols[0];
        usedColIds.add(best.id);
        transfersAuditRows.push(buildTransferRow(bt, cMeta, best, distInfo.distributor));
        return;
      }
    }

    transfersAuditRows.push({
      auditStatus: 'missing_in_erp',
      ymd: bt.ymd,
      customerName: cMeta.name,
      botId: bt.id,
      botDate: bt.messageDate,
      botAmount: botAmt,
      botChannel: bt.recipient || bt.method,
      erpId: '-',
      erpDate: '-',
      erpAmount: null,
      erpMethod: '-',
      diff: botAmt,
      note: 'تحويل مسجل بالبوت من الواتساب ولم يُسجل في تحصيلات الـ ERP'
    });
  });

  erpCollectionsPool.forEach(col => {
    if (col.ymd < from || col.ymd > to) return;
    if (usedColIds.has(col.id)) return;
    const colMeta = resolveCustomer(col.customer_name, '', col.customer_id);
    transfersAuditRows.push({
      auditStatus: 'missing_in_bot',
      ymd: col.ymd,
      customerName: colMeta.name,
      botId: '-',
      botDate: '-',
      botAmount: null,
      botChannel: '-',
      erpId: col.invoice_serial || col.id.slice(0, 8),
      erpDate: col.date,
      erpAmount: round2(col.amount || 0),
      erpMethod: col.method || '-',
      diff: -round2(col.amount || 0),
      note: 'تحصيل مسجل في الـ ERP ولم يُرصد في جروب التحويلات خلال الفترة'
    });
  });

  transfersAuditRows.sort((a, b) => (b.ymd || '').localeCompare(a.ymd || ''));

  // ==========================================
  // 3. WALLET & FACTORY COMPARISON
  // ==========================================
  const OPENING_BALANCE = 52317.27;
  const allTrf = storage.getTransfers();
  const allOut = storage.getOutflows();

  let botOfficeIn = 0;
  allTrf.forEach(t => {
    const r = (t.recipient || '').toLowerCase();
    if (r.includes('محفظة المكتب') || r.includes('فودافون 1') || r.includes('فودافون 2') || r.includes('فودافون كاش')) {
      botOfficeIn += Number(t.amount) || 0;
    }
  });

  let botOfficeOut = 0;
  let botFactoryTotal = 0;
  allOut.forEach(o => {
    const amt = Number(o.amount) || 0;
    const ch = (o.channel || '').toLowerCase();
    const sn = (o.sender || '').toLowerCase();
    const tp = (o.type || '').toLowerCase();
    const nt = (o.notes || '').toLowerCase();
    if (tp.includes('مصنع') || (o.beneficiary || '').includes('مصنع')) {
      botFactoryTotal += amt;
    }
    if (ch.includes('أبو العز') || ch.includes('ابو العز') || sn.includes('aboelezz') || tp.includes('أبو العز') || nt.includes('أبو العز') || nt.includes('ابو العز')) return;
    if (ch.includes('عادل') || sn.includes('adel') || tp.includes('عادل') || nt.includes('عادل')) return;
    if (ch.includes('مكتب') || ch.includes('فودافون 1') || ch.includes('فودافون 2') || ch.includes('فودافون كاش') || tp.includes('إكرامية') || tp.includes('نقدي')) {
      botOfficeOut += amt;
    }
  });

  const botWalletBalance = round2(OPENING_BALANCE + botOfficeIn - botOfficeOut);

  const erpWalletEntries = (cache.walletLedger || []).filter(w => {
    const ymd = toCairoYMD(w.date);
    return ymd >= from && ymd <= to;
  });
  const erpWalletIn = round2(erpWalletEntries.filter(w => w.direction === 'in').reduce((s, w) => s + (Number(w.amount) || 0), 0));
  const erpWalletOut = round2(erpWalletEntries.filter(w => w.direction === 'out').reduce((s, w) => s + (Number(w.amount) || 0), 0));
  const erpLatestWalletBal = (cache.walletLedger && cache.walletLedger[0] && cache.walletLedger[0].balance !== undefined)
    ? round2(cache.walletLedger[0].balance)
    : null;

  const erpFactoryInRange = (cache.factoryPayments || []).filter(f => {
    const ymd = toCairoYMD(f.date);
    return ymd >= from && ymd <= to;
  });
  const erpFactoryTotal = round2(erpFactoryInRange.reduce((s, f) => s + (Number(f.amount) || 0), 0));

  const countBy = (arr, fn) => arr.reduce((acc, x) => { const k = fn(x); acc[k] = (acc[k] || 0) + 1; return acc; }, {});

  return {
    range: { from, to },
    erpLastSyncAt: cache.lastSyncAt,
    summary: {
      orders: countBy(ordersAuditRows, r => r.auditStatus),
      transfers: countBy(transfersAuditRows, r => r.auditStatus),
      wallet: {
        botOfficeIn: round2(botOfficeIn),
        botOfficeOut: round2(botOfficeOut),
        botWalletBalance,
        erpWalletIn,
        erpWalletOut,
        erpLatestWalletBal,
        botFactoryTotal: round2(botFactoryTotal),
        erpFactoryTotal
      }
    },
    ordersAudit: ordersAuditRows,
    transfersAudit: transfersAuditRows
  };
}

function syncOrderStatusesFromAudit(fromYMD = '2026-11-01', toYMD = '') {
  const report = runCrossAudit(fromYMD, toYMD);
  const updatedIds = [];
  for (const row of report.ordersAudit || []) {
    if (
      row.auditStatus === 'status_mismatch' &&
      row.botId &&
      row.botId !== '-' &&
      (row.erpStatus === 'قيد التشغيل' || row.erpStatus === 'تم التسليم')
    ) {
      const updated = storage.updateOrder(row.botId, { status: row.erpStatus });
      if (updated) updatedIds.push(row.botId);
    }
  }
  return { success: true, updatedCount: updatedIds.length, updatedIds };
}

module.exports = { runCrossAudit, syncOrderStatusesFromAudit };
