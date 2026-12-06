import { findMatchingCustomer, loadErpCache, syncFromERP } from '../lib/erp-client';
import { getSettings } from '../lib/supabase';
import { currentCairoYM, normalizeArabicName, round2 } from '../parsers/normalize';
import { db } from '../repositories/db';
import { BotOrder, BotTransfer, CustomerAliasEntry, DistributorGroup, ErpCustomer } from '../types/models';
import { findDistributorForCustomer, isDistributorCustomer } from './distributors';

export interface OpeningBalanceEntry {
  id: string;
  name: string;
  phone: string;
  openingBalance: number;
}

export interface ReconciliationRow {
  key: string;
  erpId: string | null;
  name: string;
  phone: string;
  isErpLinked: boolean;
  openingBalance: number;
  erpCurrentBalance: number | null;
  ordersTotal: number;
  ordersCount: number;
  transfersTotal: number;
  transfersCount: number;
  netBalance: number;
  difference: number;
  status: string;
  isDistributor?: boolean;
  subCustomersRolledUp?: string[];
}

export interface ReconciliationResult {
  period: string;
  summary: {
    customersCount: number;
    debtorsCount: number;
    settledCount: number;
    creditCount: number;
    totalOpeningDebt: number;
    totalOrders: number;
    totalTransfers: number;
    totalNetDebt: number;
    lockedAt: string | null;
    erpLastSyncAt: string | null;
  };
  rows: ReconciliationRow[];
}

export function normalizePeriodYm(periodInput?: string): string {
  const raw = (periodInput || '').trim().toLowerCase();
  if (raw === 'november') return '2026-11';
  if (raw === 'december') return '2026-12';
  if (/^\d{4}-\d{2}$/.test(raw)) return raw;
  return currentCairoYM();
}

export function getMonthBoundsMs(periodYm: string): { startMs: number; endMs: number } {
  const [yStr, mStr] = periodYm.split('-');
  const year = parseInt(yStr, 10);
  const month = parseInt(mStr, 10);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;

  const startIso = `${year}-${String(month).padStart(2, '0')}-01T00:00:00+02:00`;
  const endIso = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01T00:00:00+02:00`;
  return {
    startMs: new Date(startIso).getTime(),
    endMs: new Date(endIso).getTime(),
  };
}

/**
 * Pure computation function (directly unit-testable without live Supabase)
 */
export function computeReconciliation(params: {
  periodYm: string;
  orders: BotOrder[];
  transfers: BotTransfer[];
  erpCustomers: ErpCustomer[];
  openingBalances: Record<string, OpeningBalanceEntry>;
  lockedAt: string | null;
  erpLastSyncAt: string | null;
  useOpeningSnapshot: boolean;
  distributorGroups?: DistributorGroup[];
  aliases?: Record<string, CustomerAliasEntry>;
}): ReconciliationResult {
  const {
    periodYm,
    orders,
    transfers,
    erpCustomers,
    openingBalances,
    lockedAt,
    erpLastSyncAt,
    useOpeningSnapshot,
    distributorGroups = [],
    aliases = {},
  } = params;
  const { startMs, endMs } = getMonthBoundsMs(periodYm);

  const periodOrders = orders.filter((o) => {
    if (o.status === 'ملغي') return false;
    const ts = new Date(o.message_ts || o.created_at || 0).getTime();
    return ts >= startMs && ts < endMs;
  });

  const periodTransfers = transfers.filter((t) => {
    if (t.status === 'ملغي') return false;
    const ts = new Date(t.message_ts || t.created_at || 0).getTime();
    return ts >= startMs && ts < endMs;
  });

  const customerMap = new Map<
    string,
    {
      key: string;
      erpId: string | null;
      name: string;
      phone: string;
      isErpLinked: boolean;
      openingBalance: number;
      erpCurrentBalance: number | null;
      ordersTotal: number;
      ordersCount: number;
      transfersTotal: number;
      transfersCount: number;
      isDistributor: boolean;
      subCustomersSet: Set<string>;
    }
  >();

  const resolveCustomerKey = (rawName: string, rawPhone = '') => {
    // 1. Check if this sub-customer belongs to a Distributor -> roll up cleanly under the Distributor's ERP account!
    const distInfo = findDistributorForCustomer(rawName, distributorGroups);
    if (distInfo) {
      const distErp =
        erpCustomers.find((c) => isDistributorCustomer(c.name, distInfo.distributor)) ||
        findMatchingCustomer(erpCustomers, distInfo.distributor, '', aliases);
      if (distErp) {
        const openVal = useOpeningSnapshot
          ? openingBalances[distErp.id] !== undefined
            ? Number(openingBalances[distErp.id].openingBalance)
            : Number(distErp.current_balance) || 0
          : 0;
        return {
          key: `erp:${distErp.id}`,
          erpId: distErp.id,
          displayName: distErp.name,
          phone: distErp.phone || '',
          erpCurrentBalance: Number(distErp.current_balance) || 0,
          openingBalance: openVal,
          isErpLinked: true,
          isDistributor: true,
          rolledSubCustomer: rawName.trim(),
        };
      }
    }

    const erpMatch = findMatchingCustomer(erpCustomers, rawName, rawPhone, aliases);
    if (erpMatch) {
      const openVal = useOpeningSnapshot
        ? openingBalances[erpMatch.id] !== undefined
          ? Number(openingBalances[erpMatch.id].openingBalance)
          : Number(erpMatch.current_balance) || 0
        : 0;
      const isDist = distributorGroups.some((g) => isDistributorCustomer(erpMatch.name, g.distributor));
      return {
        key: `erp:${erpMatch.id}`,
        erpId: erpMatch.id,
        displayName: erpMatch.name,
        phone: erpMatch.phone || rawPhone || '',
        erpCurrentBalance: Number(erpMatch.current_balance) || 0,
        openingBalance: openVal,
        isErpLinked: true,
        isDistributor: isDist,
        rolledSubCustomer: '',
      };
    }
    const norm = normalizeArabicName(rawName);
    if (!norm) return null;
    return {
      key: `bot:${norm}`,
      erpId: null,
      displayName: rawName,
      phone: rawPhone || '',
      erpCurrentBalance: null,
      openingBalance: 0,
      isErpLinked: false,
      isDistributor: false,
      rolledSubCustomer: '',
    };
  };

  const ensureEntry = (meta: NonNullable<ReturnType<typeof resolveCustomerKey>>) => {
    if (!customerMap.has(meta.key)) {
      customerMap.set(meta.key, {
        key: meta.key,
        erpId: meta.erpId,
        name: meta.displayName,
        phone: meta.phone,
        isErpLinked: meta.isErpLinked,
        openingBalance: meta.openingBalance,
        erpCurrentBalance: meta.erpCurrentBalance,
        ordersTotal: 0,
        ordersCount: 0,
        transfersTotal: 0,
        transfersCount: 0,
        isDistributor: meta.isDistributor,
        subCustomersSet: new Set<string>(),
      });
    }
    const entry = customerMap.get(meta.key)!;
    if (meta.isDistributor) entry.isDistributor = true;
    if (meta.rolledSubCustomer) entry.subCustomersSet.add(meta.rolledSubCustomer);
    return entry;
  };

  if (useOpeningSnapshot) {
    for (const c of erpCustomers) {
      const openBal =
        openingBalances[c.id] !== undefined
          ? Number(openingBalances[c.id].openingBalance) || 0
          : Number(c.current_balance) || 0;
      const curBal = Number(c.current_balance) || 0;
      if (Math.abs(openBal) > 0.01 || Math.abs(curBal) > 0.01) {
        const isDist = distributorGroups.some((g) => isDistributorCustomer(c.name, g.distributor));
        ensureEntry({
          key: `erp:${c.id}`,
          erpId: c.id,
          displayName: c.name,
          phone: c.phone || '',
          erpCurrentBalance: curBal,
          openingBalance: openBal,
          isErpLinked: true,
          isDistributor: isDist,
          rolledSubCustomer: '',
        });
      }
    }
  }

  for (const o of periodOrders) {
    const meta = resolveCustomerKey(o.customer_name, o.phone);
    if (!meta) continue;
    const entry = ensureEntry(meta);
    if (!entry.phone && o.phone) entry.phone = o.phone;
    entry.ordersTotal += Number(o.collection_amount) || 0;
    entry.ordersCount++;
  }

  for (const t of periodTransfers) {
    const meta = resolveCustomerKey(t.customer_name, '');
    if (!meta) continue;
    const entry = ensureEntry(meta);
    entry.transfersTotal += Number(t.amount) || 0;
    entry.transfersCount++;
  }

  let totalOpeningDebt = 0;
  let totalOrders = 0;
  let totalTransfers = 0;
  let totalNetDebt = 0;
  let debtorsCount = 0;
  let settledCount = 0;
  let creditCount = 0;

  const rows: ReconciliationRow[] = Array.from(customerMap.values()).map((c) => {
    const opening = round2(c.openingBalance || 0);
    const ordTot = round2(c.ordersTotal || 0);
    const trfTot = round2(c.transfersTotal || 0);
    const netBalance = round2(opening + ordTot - trfTot);

    let status = 'مطابق ومسدد';
    if (netBalance > 0.5) {
      status = trfTot === 0 && opening === 0 && ordTot > 0 ? 'غير مسدد' : 'متبقي عليه مبلغ';
      debtorsCount++;
    } else if (netBalance < -0.5) {
      status = 'رصيد زائد / دفعة مقدمة';
      creditCount++;
    } else {
      settledCount++;
    }

    totalOpeningDebt = round2(totalOpeningDebt + opening);
    totalOrders = round2(totalOrders + ordTot);
    totalTransfers = round2(totalTransfers + trfTot);
    totalNetDebt = round2(totalNetDebt + netBalance);

    return {
      key: c.key,
      erpId: c.erpId,
      name: c.name,
      phone: c.phone,
      isErpLinked: c.isErpLinked,
      erpCurrentBalance: c.erpCurrentBalance,
      ordersCount: c.ordersCount,
      transfersCount: c.transfersCount,
      openingBalance: opening,
      ordersTotal: ordTot,
      transfersTotal: trfTot,
      netBalance,
      difference: -netBalance,
      status,
      isDistributor: c.isDistributor,
      subCustomersRolledUp: Array.from(c.subCustomersSet),
    };
  });

  rows.sort((a, b) => b.netBalance - a.netBalance);

  return {
    period: periodYm,
    summary: {
      customersCount: rows.length,
      debtorsCount,
      settledCount,
      creditCount,
      totalOpeningDebt,
      totalOrders,
      totalTransfers,
      totalNetDebt,
      lockedAt,
      erpLastSyncAt,
    },
    rows,
  };
}

export async function getMonthlyReconciliation(periodInput?: string): Promise<ReconciliationResult> {
  const periodYm = normalizePeriodYm(periodInput);
  const [orders, transfers, erpCache, openingRow, settings, aliases] = await Promise.all([
    db.getOrders(),
    db.getTransfers(),
    loadErpCache(),
    db.getMonthlyOpening(periodYm),
    getSettings(),
    db.getAuditAliases(),
  ]);

  const useOpeningSnapshot = periodYm !== '2026-11';
  const openingBalances = (openingRow?.balances || {}) as Record<string, OpeningBalanceEntry>;

  return computeReconciliation({
    periodYm,
    orders,
    transfers,
    erpCustomers: erpCache.customers || [],
    openingBalances,
    lockedAt: openingRow?.locked_at || null,
    erpLastSyncAt: erpCache.last_sync_at || null,
    useOpeningSnapshot,
    distributorGroups: settings.distributor_groups || [],
    aliases,
  });
}

export async function snapshotMonthlyOpeningFromERP(periodInput?: string) {
  const periodYm = normalizePeriodYm(periodInput);
  await syncFromERP();
  const cache = await loadErpCache();
  const balances: Record<string, OpeningBalanceEntry> = {};
  for (const c of cache.customers || []) {
    balances[c.id] = {
      id: c.id,
      name: c.name,
      phone: c.phone || '',
      openingBalance: Number(c.current_balance) || 0,
    };
  }
  const saved = await db.saveMonthlyOpening(periodYm, balances, cache.last_sync_at);
  return {
    success: true,
    period: periodYm,
    lockedAt: saved.locked_at,
    customersCount: Object.keys(balances).length,
  };
}
