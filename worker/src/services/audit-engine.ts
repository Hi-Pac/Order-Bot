import { findMatchingCustomer, loadErpCache } from '../lib/erp-client';
import { getSettings } from '../lib/supabase';
import { normalizeArabicName, round2, toCairoYMD } from '../parsers/normalize';
import { db } from '../repositories/db';
import { BotOrder, BotOutflow, BotTransfer, DistributorGroup, ErpSyncCache } from '../types/models';

const AMOUNT_TOLERANCE = 10;

function daysDiff(ymdA: string, ymdB: string): number {
  if (!ymdA || !ymdB) return 999;
  const a = new Date(`${ymdA}T00:00:00Z`).getTime();
  const b = new Date(`${ymdB}T00:00:00Z`).getTime();
  return Math.round(Math.abs(a - b) / (24 * 60 * 60 * 1000));
}

function addDaysYMD(ymd: string, delta: number): string {
  if (!ymd) return '';
  const d = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return ymd;
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function findDistributorForCustomer(
  rawName: string,
  distributorGroups: DistributorGroup[]
): { distributor: string; distNorm: string } | null {
  const norm = normalizeArabicName(rawName);
  if (!norm) return null;
  for (const grp of distributorGroups) {
    const distNorm = normalizeArabicName(grp.distributor);
    if (norm === distNorm) continue;
    const hit = (grp.subCustomers || []).some((sc) => {
      const scNorm = normalizeArabicName(sc);
      return Boolean(scNorm && (norm === scNorm || norm.includes(scNorm) || scNorm.includes(norm)));
    });
    if (hit) return { distributor: grp.distributor, distNorm };
  }
  return null;
}

function isDistributorCustomer(rawName: string, distNorm: string): boolean {
  const norm = normalizeArabicName(rawName);
  return Boolean(norm && (norm === distNorm || norm.includes(distNorm) || distNorm.includes(norm)));
}

export interface CrossAuditInput {
  fromYMD?: string;
  toYMD?: string;
  orders: BotOrder[];
  transfers: BotTransfer[];
  outflows: BotOutflow[];
  erpCache: ErpSyncCache;
  openingBalance: number;
  openingDateYMD?: string;
  distributorGroups: DistributorGroup[];
}

export function isOfficeWalletTransfer(t: Pick<BotTransfer, 'recipient' | 'account_type'>): boolean {
  const r = (t.recipient || '').toLowerCase();
  const acc = (t.account_type || '').toLowerCase();
  if (r.includes('أبو العز') || r.includes('ابو العز') || r.includes('عادل') || r.includes('مصنع')) {
    return false;
  }
  if (acc.startsWith('محفظة_المكتب')) return true;
  return (
    r.includes('محفظة المكتب') ||
    /فو?ا?د[ا]?فون\s*(?:كاش|1|2)/i.test(r)
  );
}

export function isOfficeWalletOutflow(o: Pick<BotOutflow, 'channel' | 'sender' | 'type' | 'notes'>): boolean {
  const ch = (o.channel || '').toLowerCase();
  const sn = (o.sender || '').toLowerCase();
  const tp = (o.type || '').toLowerCase();
  const nt = (o.notes || '').toLowerCase();
  if (
    ch.includes('أبو العز') ||
    ch.includes('ابو العز') ||
    sn.includes('aboelezz') ||
    tp.includes('أبو العز') ||
    nt.includes('أبو العز') ||
    nt.includes('ابو العز')
  ) {
    return false;
  }
  if (ch.includes('عادل') || sn.includes('adel') || tp.includes('عادل') || nt.includes('عادل')) {
    return false;
  }
  return (
    ch.includes('مكتب') ||
    /فو?ا?د[ا]?فون\s*(?:كاش|1|2)/i.test(ch) ||
    tp.includes('إكرامية') ||
    tp.includes('نقدي')
  );
}

export function computeCrossAudit(input: CrossAuditInput) {
  const todayYMD = toCairoYMD(new Date());
  const from = input.fromYMD || '2026-11-01';
  const to = input.toYMD || todayYMD;
  const toPlus1 = addDaysYMD(to, 1);

  const erpCustomers = input.erpCache.customers || [];
  const erpCustById = new Map(erpCustomers.map((c) => [c.id, c]));

  const resolveCustomer = (rawName: string, rawPhone = '', explicitErpId?: string | null) => {
    if (explicitErpId && erpCustById.has(explicitErpId)) {
      const c = erpCustById.get(explicitErpId)!;
      return { key: `erp:${c.id}`, erpId: c.id, name: c.name, currentBalance: Number(c.current_balance) || 0 };
    }
    const match = findMatchingCustomer(erpCustomers, rawName, rawPhone);
    if (match) {
      return { key: `erp:${match.id}`, erpId: match.id, name: match.name, currentBalance: Number(match.current_balance) || 0 };
    }
    return {
      key: `bot:${normalizeArabicName(rawName)}`,
      erpId: null,
      name: rawName || 'غير معروف',
      currentBalance: null as number | null,
    };
  };

  // 1. ORDERS vs ERP INVOICES
  const botOrders = input.orders
    .filter((o) => o.status !== 'ملغي')
    .map((o) => ({ ...o, ymd: toCairoYMD(o.message_ts || o.created_at) }))
    .filter((o) => o.ymd >= from && o.ymd <= to);

  const erpInvoicesPool = (input.erpCache.recent_invoices || [])
    .filter((inv) => inv.status !== 'cancelled')
    .map((inv) => ({ ...inv, ymd: toCairoYMD(inv.date) }))
    .filter((inv) => inv.ymd >= from && inv.ymd <= toPlus1);

  const usedErpInvIds = new Set<string>();
  const unmatchedBotOrders: Array<{ bo: (typeof botOrders)[number]; cMeta: ReturnType<typeof resolveCustomer> }> = [];
  const ordersAuditRows: Array<Record<string, unknown>> = [];

  const buildOrderRow = (
    bo: (typeof botOrders)[number],
    cMeta: ReturnType<typeof resolveCustomer>,
    best: (typeof erpInvoicesPool)[number],
    viaDistributor: string | null
  ) => {
    const botAmt = Number(bo.collection_amount) || 0;
    const botStatus = bo.status === 'قيد التشغيل' ? 'in_progress' : 'delivered';
    const erpAmt = round2(best.net_amount || 0);
    const erpDeliv = (best.delivery_status || 'delivered') === 'in_progress' ? 'in_progress' : 'delivered';
    const erpStatusLabel = erpDeliv === 'in_progress' ? 'قيد التشغيل' : 'تم التسليم';
    const diff = round2(botAmt - erpAmt);

    let auditStatus = 'matched';
    const notes: string[] = [];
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

    if (best.ymd > bo.ymd) notes.push(`إدخال اليوم التالي بالـ ERP (${best.ymd})`);
    if (viaDistributor) notes.push(`مطابق عبر الموزع (${viaDistributor})`);

    return {
      auditStatus,
      ymd: bo.ymd,
      customerName: cMeta.name,
      botId: bo.id,
      botDate: bo.message_date,
      botAmount: botAmt,
      botStatus: bo.status,
      erpSerial: best.serial || best.id,
      erpDate: best.date,
      erpAmount: erpAmt,
      erpStatus: erpStatusLabel,
      diff,
      note: notes.join(' • '),
    };
  };

  for (const bo of botOrders) {
    const cMeta = resolveCustomer(bo.customer_name, bo.phone);
    const botAmt = Number(bo.collection_amount) || 0;
    const candidates = erpInvoicesPool.filter((inv) => {
      if (usedErpInvIds.has(inv.id)) return false;
      const invMeta = resolveCustomer(inv.customer_name || '', '', inv.customer_id);
      return invMeta.key === cMeta.key && daysDiff(bo.ymd, inv.ymd) <= 3;
    });

    if (!candidates.length) {
      unmatchedBotOrders.push({ bo, cMeta });
      continue;
    }

    candidates.sort((a, b) => {
      const dAmtA = Math.abs((Number(a.net_amount) || 0) - botAmt);
      const dAmtB = Math.abs((Number(b.net_amount) || 0) - botAmt);
      const tolA = dAmtA <= AMOUNT_TOLERANCE ? 0 : 1;
      const tolB = dAmtB <= AMOUNT_TOLERANCE ? 0 : 1;
      if (tolA !== tolB) return tolA - tolB;
      const dDay = daysDiff(bo.ymd, a.ymd) - daysDiff(bo.ymd, b.ymd);
      return dDay !== 0 ? dDay : dAmtA - dAmtB;
    });

    const best = candidates[0];
    usedErpInvIds.add(best.id);
    ordersAuditRows.push(buildOrderRow(bo, cMeta, best, null));
  }

  for (const { bo, cMeta } of unmatchedBotOrders) {
    const botAmt = Number(bo.collection_amount) || 0;
    const distInfo =
      findDistributorForCustomer(cMeta.name, input.distributorGroups) ||
      findDistributorForCustomer(bo.customer_name, input.distributorGroups);

    if (distInfo) {
      const distCandidates = erpInvoicesPool.filter((inv) => {
        if (usedErpInvIds.has(inv.id)) return false;
        const invMeta = resolveCustomer(inv.customer_name || '', '', inv.customer_id);
        return (
          isDistributorCustomer(invMeta.name, distInfo.distNorm) &&
          daysDiff(bo.ymd, inv.ymd) <= 2 &&
          Math.abs((Number(inv.net_amount) || 0) - botAmt) <= AMOUNT_TOLERANCE
        );
      });
      if (distCandidates.length) {
        distCandidates.sort((a, b) => daysDiff(bo.ymd, a.ymd) - daysDiff(bo.ymd, b.ymd));
        const best = distCandidates[0];
        usedErpInvIds.add(best.id);
        ordersAuditRows.push(buildOrderRow(bo, cMeta, best, distInfo.distributor));
        continue;
      }
    }

    ordersAuditRows.push({
      auditStatus: 'missing_in_erp',
      ymd: bo.ymd,
      customerName: cMeta.name,
      botId: bo.id,
      botDate: bo.message_date,
      botAmount: botAmt,
      botStatus: bo.status,
      erpSerial: '-',
      erpDate: '-',
      erpAmount: null,
      erpStatus: '-',
      diff: botAmt,
      note: distInfo
        ? `طلبية موجودة على الواتساب (تابع للموزع ${distInfo.distributor}) ولم يُعثر على فاتورة مطابقة بالـ ERP`
        : 'طلبية موجودة على الواتساب ولم تُسجل كفاتورة في الـ ERP',
    });
  }

  for (const inv of erpInvoicesPool) {
    if (inv.ymd < from || inv.ymd > to || usedErpInvIds.has(inv.id)) continue;
    const invMeta = resolveCustomer(inv.customer_name || '', '', inv.customer_id);
    const erpDeliv = (inv.delivery_status || 'delivered') === 'in_progress' ? 'قيد التشغيل' : 'تم التسليم';
    const isDist = input.distributorGroups.some((g) =>
      isDistributorCustomer(invMeta.name, normalizeArabicName(g.distributor))
    );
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
        : 'فاتورة مسجلة في الـ ERP ولم تُرصد في طلبيات البوت خلال الفترة',
    });
  }
  ordersAuditRows.sort((a, b) => String(b.ymd || '').localeCompare(String(a.ymd || '')));

  // 2. TRANSFERS vs ERP COLLECTIONS
  const allBotTransfers = input.transfers
    .filter((t) => {
      const cn = (t.customer_name || '').trim();
      return Boolean(cn && !cn.includes('أبو العز') && !cn.includes('ابو العز') && !cn.includes('محمد عادل'));
    })
    .map((t) => ({ ...t, ymd: toCairoYMD(t.message_ts || t.created_at) }))
    .filter((t) => t.ymd >= from && t.ymd <= to);

  const erpCollectionsPool = (input.erpCache.collections || [])
    .map((col) => ({ ...col, ymd: toCairoYMD(col.date) }))
    .filter((col) => col.ymd >= from && col.ymd <= toPlus1);

  const usedColIds = new Set<string>();
  const unmatchedBotTransfers: Array<{ bt: (typeof allBotTransfers)[number]; cMeta: ReturnType<typeof resolveCustomer> }> = [];
  const transfersAuditRows: Array<Record<string, unknown>> = [];

  const buildTransferRow = (
    bt: (typeof allBotTransfers)[number],
    cMeta: ReturnType<typeof resolveCustomer>,
    best: (typeof erpCollectionsPool)[number],
    viaDistributor: string | null
  ) => {
    const botAmt = round2(bt.amount || 0);
    const erpAmt = round2(best.amount || 0);
    const diff = round2(botAmt - erpAmt);
    const isMatched = Math.abs(diff) <= AMOUNT_TOLERANCE;
    const notes: string[] = [
      isMatched ? (diff !== 0 ? `متطابق (فرق تقريب بسيط ${diff} ج.م)` : 'متطابق') : `فرق مبلغ ${diff} ج.م بين تحصيل الواتساب والـ ERP`,
    ];
    if (best.ymd > bt.ymd) notes.push(`إدخال اليوم التالي بالـ ERP (${best.ymd})`);
    if (viaDistributor) notes.push(`مطابق عبر الموزع (${viaDistributor})`);

    return {
      auditStatus: isMatched ? 'matched' : 'amount_mismatch',
      ymd: bt.ymd,
      customerName: cMeta.name,
      botId: bt.id,
      botDate: bt.message_date,
      botAmount: botAmt,
      botChannel: bt.recipient || bt.method,
      erpId: best.invoice_serial || best.id.slice(0, 8),
      erpDate: best.date,
      erpAmount: erpAmt,
      erpMethod: best.method || '-',
      diff,
      note: notes.join(' • '),
    };
  };

  for (const bt of allBotTransfers) {
    const cMeta = resolveCustomer(bt.customer_name, '');
    const botAmt = round2(bt.amount || 0);
    const candidates = erpCollectionsPool.filter((col) => {
      if (usedColIds.has(col.id)) return false;
      const colMeta = resolveCustomer(col.customer_name || '', '', col.customer_id);
      return colMeta.key === cMeta.key && daysDiff(bt.ymd, col.ymd) <= 3;
    });

    if (!candidates.length) {
      unmatchedBotTransfers.push({ bt, cMeta });
      continue;
    }

    candidates.sort((a, b) => {
      const dAmtA = Math.abs((Number(a.amount) || 0) - botAmt);
      const dAmtB = Math.abs((Number(b.amount) || 0) - botAmt);
      const tolA = dAmtA <= AMOUNT_TOLERANCE ? 0 : 1;
      const tolB = dAmtB <= AMOUNT_TOLERANCE ? 0 : 1;
      if (tolA !== tolB) return tolA - tolB;
      const dDay = daysDiff(bt.ymd, a.ymd) - daysDiff(bt.ymd, b.ymd);
      return dDay !== 0 ? dDay : dAmtA - dAmtB;
    });

    const best = candidates[0];
    usedColIds.add(best.id);
    transfersAuditRows.push(buildTransferRow(bt, cMeta, best, null));
  }

  for (const { bt, cMeta } of unmatchedBotTransfers) {
    const botAmt = round2(bt.amount || 0);
    const distInfo =
      findDistributorForCustomer(cMeta.name, input.distributorGroups) ||
      findDistributorForCustomer(bt.customer_name, input.distributorGroups);

    if (distInfo) {
      const distCols = erpCollectionsPool.filter((col) => {
        if (usedColIds.has(col.id)) return false;
        const colMeta = resolveCustomer(col.customer_name || '', '', col.customer_id);
        return (
          isDistributorCustomer(colMeta.name, distInfo.distNorm) &&
          daysDiff(bt.ymd, col.ymd) <= 2 &&
          Math.abs((Number(col.amount) || 0) - botAmt) <= AMOUNT_TOLERANCE
        );
      });
      if (distCols.length) {
        distCols.sort((a, b) => daysDiff(bt.ymd, a.ymd) - daysDiff(bt.ymd, b.ymd));
        const best = distCols[0];
        usedColIds.add(best.id);
        transfersAuditRows.push(buildTransferRow(bt, cMeta, best, distInfo.distributor));
        continue;
      }
    }

    transfersAuditRows.push({
      auditStatus: 'missing_in_erp',
      ymd: bt.ymd,
      customerName: cMeta.name,
      botId: bt.id,
      botDate: bt.message_date,
      botAmount: botAmt,
      botChannel: bt.recipient || bt.method,
      erpId: '-',
      erpDate: '-',
      erpAmount: null,
      erpMethod: '-',
      diff: botAmt,
      note: 'تحويل مسجل بالبوت من الواتساب ولم يُسجل في تحصيلات الـ ERP',
    });
  }

  for (const col of erpCollectionsPool) {
    if (col.ymd < from || col.ymd > to || usedColIds.has(col.id)) continue;
    const colMeta = resolveCustomer(col.customer_name || '', '', col.customer_id);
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
      note: 'تحصيل مسجل في الـ ERP ولم يُرصد في جروب التحويلات خلال الفترة',
    });
  }
  transfersAuditRows.sort((a, b) => String(b.ymd || '').localeCompare(String(a.ymd || '')));

  // 3. WALLET & FACTORY COMPARISON (Opening balance & date come from bot_settings!)
  const walletStartYMD = input.openingDateYMD || '2026-11-01';
  let botOfficeIn = 0;
  for (const t of input.transfers) {
    const ymd = toCairoYMD(t.message_ts || t.created_at);
    if (ymd && ymd < walletStartYMD) continue;
    if (isOfficeWalletTransfer(t)) {
      botOfficeIn += Number(t.amount) || 0;
    }
  }

  let botOfficeOut = 0;
  let botFactoryTotal = 0;
  for (const o of input.outflows) {
    const amt = Number(o.amount) || 0;
    const tp = (o.type || '').toLowerCase();
    if (tp.includes('مصنع') || (o.beneficiary || '').includes('مصنع')) {
      botFactoryTotal += amt;
    }
    const ymd = toCairoYMD(o.message_ts || o.created_at);
    if (ymd && ymd < walletStartYMD) continue;
    if (isOfficeWalletOutflow(o)) {
      botOfficeOut += amt;
    }
  }

  const botWalletBalance = round2(input.openingBalance + botOfficeIn - botOfficeOut);

  const erpWalletEntries = (input.erpCache.wallet_ledger || []).filter((w) => {
    const ymd = toCairoYMD(w.date);
    return ymd >= from && ymd <= to;
  });
  const erpWalletIn = round2(
    erpWalletEntries.filter((w) => w.direction === 'in').reduce((s, w) => s + (Number(w.amount) || 0), 0)
  );
  const erpWalletOut = round2(
    erpWalletEntries.filter((w) => w.direction === 'out').reduce((s, w) => s + (Number(w.amount) || 0), 0)
  );
  const erpLatestWalletBal =
    input.erpCache.wallet_ledger?.[0]?.balance !== undefined && input.erpCache.wallet_ledger?.[0]?.balance !== null
      ? round2(Number(input.erpCache.wallet_ledger[0].balance))
      : null;
  const walletVariance = erpLatestWalletBal !== null ? round2(botWalletBalance - erpLatestWalletBal) : null;

  const erpFactoryTotal = round2(
    (input.erpCache.factory_payments || [])
      .filter((f) => {
        const ymd = toCairoYMD(f.date);
        return ymd >= from && ymd <= to;
      })
      .reduce((s, f) => s + (Number(f.amount) || 0), 0)
  );

  const countBy = (arr: Array<Record<string, unknown>>) =>
    arr.reduce<Record<string, number>>((acc, x) => {
      const k = String(x.auditStatus || 'unknown');
      acc[k] = (acc[k] || 0) + 1;
      return acc;
    }, {});

  return {
    range: { from, to },
    erpLastSyncAt: input.erpCache.last_sync_at,
    summary: {
      orders: countBy(ordersAuditRows),
      transfers: countBy(transfersAuditRows),
      wallet: {
        openingBalance: round2(input.openingBalance),
        botOfficeIn: round2(botOfficeIn),
        botOfficeOut: round2(botOfficeOut),
        botWalletBalance,
        erpWalletIn,
        erpWalletOut,
        erpLatestWalletBal,
        walletVariance,
        botFactoryTotal: round2(botFactoryTotal),
        erpFactoryTotal,
      },
    },
    ordersAudit: ordersAuditRows,
    transfersAudit: transfersAuditRows,
  };
}

export async function runCrossAudit(fromYMD = '2026-11-01', toYMD = '') {
  const [orders, transfers, outflows, erpCache, settings] = await Promise.all([
    db.getOrders(),
    db.getTransfers(),
    db.getOutflows(),
    loadErpCache(),
    getSettings(),
  ]);

  return computeCrossAudit({
    fromYMD,
    toYMD,
    orders,
    transfers,
    outflows,
    erpCache,
    openingBalance: Number(settings.office_wallet_opening_balance) || 52317.27,
    openingDateYMD: settings.office_wallet_opening_date || '2026-11-01',
    distributorGroups: settings.distributor_groups || [],
  });
}

export async function syncOrderStatusesFromAudit(fromYMD = '2026-11-01', toYMD = '') {
  const report = await runCrossAudit(fromYMD, toYMD);
  const updatedIds: string[] = [];
  for (const row of report.ordersAudit) {
    if (
      row.auditStatus === 'status_mismatch' &&
      typeof row.botId === 'string' &&
      row.botId !== '-' &&
      (row.erpStatus === 'قيد التشغيل' || row.erpStatus === 'تم التسليم')
    ) {
      const updated = await db.updateOrder(row.botId, { status: String(row.erpStatus) });
      if (updated) updatedIds.push(row.botId);
    }
  }
  return { success: true, updatedCount: updatedIds.length, updatedIds };
}
