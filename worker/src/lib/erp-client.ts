import { env, isBotSupabaseConfigured, isErpConfigured } from '../config/env';
import { ErpCustomer, ErpInvoice, ErpSyncCache, ErpWalletEntry } from '../types/models';
import { normalizeArabicName, round2 } from '../parsers/normalize';
import { getBotSupabase } from './supabase';
import { logger } from './logger';

const EMPTY_CACHE: ErpSyncCache = {
  last_sync_at: null,
  customers: [],
  products: [],
  in_progress_invoices: [],
  recent_invoices: [],
  collections: [],
  wallet_ledger: [],
  factory_payments: [],
  office_payments: [],
};

let memoryCache: ErpSyncCache = { ...EMPTY_CACHE };

/**
 * 100% READ-ONLY GET request to Elharamain ERP Supabase REST API.
 * Never performs POST, PUT, PATCH, or DELETE against ERP.
 */
async function erpReadOnlyGet<T>(tableAndQuery: string): Promise<T> {
  if (!isErpConfigured()) {
    throw new Error('ERP_SUPABASE_URL / ERP_SUPABASE_SERVICE_ROLE_KEY not configured');
  }
  const url = `${env.ERP_SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/${tableAndQuery}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      apikey: env.ERP_SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.ERP_SUPABASE_SERVICE_ROLE_KEY}`,
      Accept: 'application/json',
    },
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`ERP GET ${tableAndQuery} failed (${res.status}): ${errText.slice(0, 140)}`);
  }
  return (await res.json()) as T;
}

/**
 * 100% READ-ONLY paginated GET helper so tables exceeding PostgREST's 1000-row cap
 * (such as wallet_ledger) are fetched completely without silent truncation.
 */
async function erpReadOnlyGetAll<T>(baseQuery: string, pageSize = 1000, maxPages = 20): Promise<T[]> {
  const all: T[] = [];
  for (let page = 0; page < maxPages; page++) {
    const offset = page * pageSize;
    const sep = baseQuery.includes('?') ? '&' : '?';
    const chunk = await erpReadOnlyGet<T[]>(`${baseQuery}${sep}limit=${pageSize}&offset=${offset}`);
    if (!Array.isArray(chunk) || chunk.length === 0) break;
    all.push(...chunk);
    if (chunk.length < pageSize) break;
  }
  return all;
}

/**
 * Reconstructs the official Elharamain ERP running wallet balance from
 * app_settings.data.openingWalletBalance + chronological wallet_ledger movements
 * (matching Elharamain ERP's own helpers.js formula, since the raw `balance` column is 0).
 */
export function computeErpWalletRunningBalances(
  entries: ErpWalletEntry[],
  openingWalletBalance: number
): ErpWalletEntry[] {
  const asc = [...entries].sort((a, b) => {
    const cmpDate = String(a.date || '').localeCompare(String(b.date || ''));
    if (cmpDate !== 0) return cmpDate;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });

  let running = Number(openingWalletBalance) || 0;
  const withRunning = asc.map((row) => {
    const amt = Number(row.amount) || 0;
    if (row.direction === 'in') running += amt;
    else running -= amt;
    return { ...row, balance: round2(running) };
  });

  // Keep descending order (latest entry at index 0 holds the exact official ERP wallet balance)
  return withRunning.reverse();
}

export async function loadErpCache(): Promise<ErpSyncCache> {
  if (memoryCache.last_sync_at) {
    return memoryCache;
  }
  if (!isBotSupabaseConfigured()) {
    return memoryCache;
  }
  try {
    const sb = getBotSupabase();
    const { data, error } = await sb.from('erp_sync_cache').select('*').eq('id', 1).maybeSingle();
    if (error) throw error;
    if (data) {
      memoryCache = {
        last_sync_at: data.last_sync_at || null,
        customers: data.customers || [],
        products: data.products || [],
        in_progress_invoices: data.in_progress_invoices || [],
        recent_invoices: data.recent_invoices || [],
        collections: data.collections || [],
        wallet_ledger: data.wallet_ledger || [],
        factory_payments: data.factory_payments || [],
        office_payments: data.office_payments || [],
      };
    }
  } catch (err) {
    logger.warn({ err }, 'Could not load erp_sync_cache from Bot Supabase');
  }
  return memoryCache;
}

export async function syncFromERP(): Promise<{
  success: boolean;
  lastSyncAt: string;
  counts: Record<string, number>;
}> {
  const [customers, products, recentInvoices, collections, rawWalletLedger, erpAppSettings, factoryPayments, officePayments] =
    await Promise.all([
      erpReadOnlyGet<ErpCustomer[]>(
        'customers?select=id,name,phone,address,opening_balance,current_balance&order=name.asc&limit=5000'
      ),
      erpReadOnlyGet<Record<string, unknown>[]>('products?select=*&limit=5000'),
      erpReadOnlyGet<ErpInvoice[]>(
        'invoices?select=id,serial,date,customer_id,customer_name,sales_rep,net_amount,delivery_status,status&is_deleted=is.false&order=date.desc&limit=1000'
      ).catch(() =>
        erpReadOnlyGet<ErpInvoice[]>(
          'invoices?select=id,serial,date,customer_id,customer_name,sales_rep,net_amount,delivery_status,status&deleted_at=is.null&order=date.desc&limit=1000'
        )
      ),
      erpReadOnlyGet<ErpSyncCache['collections']>(
        'collections?select=id,date,customer_id,customer_name,invoice_serial,amount,method,employee,notes&order=date.desc&limit=1000'
      ).catch(() => []),
      erpReadOnlyGetAll<ErpWalletEntry>(
        'wallet_ledger?select=id,date,direction,category,counterparty,invoice_serial,amount,method,balance,notes&order=date.asc,id.asc'
      ).catch(() => []),
      erpReadOnlyGet<Array<{ id?: string; data?: { openingWalletBalance?: number } }>>(
        'app_settings?select=id,data&limit=5'
      ).catch(() => []),
      erpReadOnlyGet<ErpSyncCache['factory_payments']>(
        'factory_payments?select=id,date,amount,method,reference,notes&order=date.desc&limit=1000'
      ).catch(() => []),
      erpReadOnlyGet<Record<string, unknown>[]>(
        'office_payments?select=id,date,amount,category,method,reference,notes&order=date.desc&limit=1000'
      ).catch(() => []),
    ]);

  const erpOpeningWalletBalance = Number(
    erpAppSettings?.find((s) => s.id === 'main')?.data?.openingWalletBalance ??
      erpAppSettings?.[0]?.data?.openingWalletBalance ??
      0
  );
  const walletLedger = computeErpWalletRunningBalances(rawWalletLedger || [], erpOpeningWalletBalance);

  const inProgressInvoices = (recentInvoices || []).filter(
    (inv) => inv.status !== 'cancelled' && (inv.delivery_status || 'delivered') === 'in_progress'
  );

  const nowIso = new Date().toISOString();
  const nextCache: ErpSyncCache = {
    last_sync_at: nowIso,
    customers: customers || [],
    products: products || [],
    in_progress_invoices: inProgressInvoices,
    recent_invoices: recentInvoices || [],
    collections: collections || [],
    wallet_ledger: walletLedger || [],
    factory_payments: factoryPayments || [],
    office_payments: officePayments || [],
  };

  memoryCache = nextCache;

  if (isBotSupabaseConfigured()) {
    const sb = getBotSupabase();
    const { error } = await sb.from('erp_sync_cache').upsert({ id: 1, ...nextCache }, { onConflict: 'id' });
    if (error) {
      logger.error({ error }, 'Failed persisting erp_sync_cache to Bot Supabase');
    }
  }

  return {
    success: true,
    lastSyncAt: nowIso,
    counts: {
      customers: nextCache.customers.length,
      products: nextCache.products.length,
      inProgressInvoices: nextCache.in_progress_invoices.length,
      recentInvoices: nextCache.recent_invoices.length,
      collections: nextCache.collections.length,
      walletLedger: nextCache.wallet_ledger.length,
      factoryPayments: nextCache.factory_payments.length,
      officePayments: nextCache.office_payments.length,
    },
  };
}

export function findMatchingCustomer(
  customers: ErpCustomer[],
  name: string,
  phone = ''
): ErpCustomer | null {
  if (!customers.length) return null;

  const cleanPhone = (phone || '').replace(/\D/g, '');
  if (cleanPhone.length >= 10) {
    const tail = cleanPhone.slice(-10);
    const byPhone = customers.find((c) => (c.phone || '').replace(/\D/g, '').includes(tail));
    if (byPhone) return byPhone;
  }

  const target = normalizeArabicName(name);
  if (!target || target.length < 3) return null;

  const exact = customers.find((c) => normalizeArabicName(c.name) === target);
  if (exact) return exact;

  return (
    customers.find((c) => {
      const cn = normalizeArabicName(c.name);
      return Boolean(cn && (cn.includes(target) || target.includes(cn)));
    }) || null
  );
}
