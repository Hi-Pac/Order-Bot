import { env, isBotSupabaseConfigured, isErpConfigured } from '../config/env';
import {
  CustomerAliasEntry,
  ErpCustomer,
  ErpInvoice,
  ErpReturn,
  ErpSyncCache,
  ErpWalletEntry,
} from '../types/models';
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
  returns: [],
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

export interface VerifiedErpUser {
  id: string;
  email: string;
  name: string;
  role: string;
  status: string;
  canArbitrate: boolean;
}

const erpTokenCache = new Map<string, { user: VerifiedErpUser; expiresAt: number }>();

/**
 * Verifies an Elharamain ERP Supabase Auth Bearer JWT against ERP Auth + public.users + role_permissions.
 * Allows seamless, zero-double-login access from the ERP Arbitration Console while enforcing strict RBAC.
 */
export async function verifyErpUserToken(token: string): Promise<VerifiedErpUser | null> {
  if (!isErpConfigured() || !token) return null;

  const cacheKey = token.slice(-32);
  const cached = erpTokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  try {
    const baseUrl = env.ERP_SUPABASE_URL.replace(/\/+$/, '');
    const authRes = await fetch(`${baseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: env.ERP_SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });
    if (!authRes.ok) return null;
    const authUser = (await authRes.json()) as { id?: string; email?: string };
    const email = String(authUser?.email || '').trim().toLowerCase();
    if (!email) return null;

    const users = await erpReadOnlyGet<
      Array<{ id?: string; email?: string; name?: string; role?: string; status?: string }>
    >(`users?select=id,email,name,role,status&email=eq.${encodeURIComponent(email)}&limit=1`);
    const u = users?.[0];
    if (!u || u.status !== 'active') return null;

    const role = String(u.role || '').trim().toLowerCase();
    let canArbitrate = role === 'admin' || role === 'manager';

    // Also allow custom roles explicitly granted view permission on auditArbitration or settings
    if (!canArbitrate && role) {
      const perms = await erpReadOnlyGet<Array<{ page?: string; can_view?: boolean }>>(
        `role_permissions?select=page,can_view&role_name=eq.${encodeURIComponent(role)}&page=in.(auditArbitration,settings)&can_view=is.true&limit=2`
      ).catch(() => []);
      if (perms && perms.length > 0) canArbitrate = true;
    }

    const verified: VerifiedErpUser = {
      id: String(u.id || authUser.id || email),
      email,
      name: String(u.name || email),
      role,
      status: String(u.status || 'active'),
      canArbitrate,
    };

    // Keep cache bounded & fresh (60s TTL)
    if (erpTokenCache.size > 200) erpTokenCache.clear();
    erpTokenCache.set(cacheKey, { user: verified, expiresAt: Date.now() + 60_000 });
    return verified;
  } catch {
    return null;
  }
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
    const [{ data, error }, returnsRes] = await Promise.all([
      sb.from('erp_sync_cache').select('*').eq('id', 1).maybeSingle(),
      sb.from('bot_monthly_openings').select('balances').eq('period_ym', '__erp_returns_cache__').maybeSingle(),
    ]);
    if (error) throw error;
    const cachedReturns = Array.isArray((returnsRes.data?.balances as { items?: ErpReturn[] } | null)?.items)
      ? ((returnsRes.data?.balances as { items: ErpReturn[] }).items)
      : [];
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
        returns: cachedReturns,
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
  const [
    customers,
    products,
    recentInvoices,
    collections,
    rawWalletLedger,
    erpAppSettings,
    factoryPayments,
    officePayments,
    erpReturns,
  ] = await Promise.all([
    erpReadOnlyGetAll<ErpCustomer>(
      'customers?select=id,name,phone,address,opening_balance,current_balance,discount_rate&order=name.asc'
    ),
    erpReadOnlyGetAll<Record<string, unknown>>('products?select=*&order=id.asc'),
    erpReadOnlyGetAll<ErpInvoice>(
      'invoices?select=id,serial,date,customer_id,customer_name,sales_rep,created_by,gross_amount,discount_amount,net_amount,delivery_status,status&deleted_at=is.null&date=gte.2026-10-01&order=date.desc,id.desc'
    ),
    erpReadOnlyGetAll<ErpSyncCache['collections'][number]>(
      'collections?select=id,date,customer_id,customer_name,invoice_serial,amount,method,employee,notes&date=gte.2026-10-01&order=date.desc,id.desc'
    ).catch(() => []),
    erpReadOnlyGetAll<ErpWalletEntry>(
      'wallet_ledger?select=id,date,direction,category,counterparty,invoice_serial,amount,method,balance,notes&order=date.asc,id.asc'
    ).catch(() => []),
    erpReadOnlyGet<Array<{ id?: string; data?: { openingWalletBalance?: number } }>>(
      'app_settings?select=id,data&limit=5'
    ).catch(() => []),
    erpReadOnlyGetAll<ErpSyncCache['factory_payments'][number]>(
      'factory_payments?select=id,date,amount,method,reference,notes&date=gte.2026-10-01&order=date.desc,id.desc'
    ).catch(() => []),
    erpReadOnlyGetAll<Record<string, unknown>>(
      'office_payments?select=id,date,amount,category,method,reference,notes&date=gte.2026-10-01&order=date.desc,id.desc'
    ).catch(() => []),
    erpReadOnlyGetAll<ErpReturn>(
      'returns?select=id,date,customer_id,customer_name,amount,invoice_serial,reason&date=gte.2026-10-01&order=date.desc,id.desc'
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
    returns: erpReturns || [],
  };

  memoryCache = nextCache;

  if (isBotSupabaseConfigured()) {
    const sb = getBotSupabase();
    const { returns: returnsList, ...dbCachePayload } = nextCache;
    const [{ error }, returnsSave] = await Promise.all([
      sb.from('erp_sync_cache').upsert({ id: 1, ...dbCachePayload }, { onConflict: 'id' }),
      sb.from('bot_monthly_openings').upsert(
        {
          period_ym: '__erp_returns_cache__',
          locked_at: nowIso,
          erp_last_sync_at: nowIso,
          balances: { items: returnsList || [] },
        },
        { onConflict: 'period_ym' }
      ),
    ]);
    if (error) {
      logger.error({ error }, 'Failed persisting erp_sync_cache to Bot Supabase');
    }
    if (returnsSave.error) {
      logger.warn({ error: returnsSave.error }, 'Failed persisting ERP returns cache');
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
      returns: (nextCache.returns || []).length,
    },
  };
}

export function cleanCustomerForMatch(raw: string): string {
  const stripped = String(raw || '')
    .trim()
    .replace(/(?:لاغي|ملغي|ملغى|لاغى)/gi, ' ')
    .replace(/[0-9٠-٩]+/g, ' ')
    // Single-letter titles (ا/، أ/، م/، د/، ك/) MUST have an explicit separator or space — never strip the first letter of محمد or احمد!
    .replace(
      /^(?:(?:ا|أ|إ|آ|م|د|ك)\s*[/\\.\-:]\s*|(?:ا|أ|إ|آ|م|د|ك)\s+(?=\S)|(?:أستاذ|استاذ|الاستاذ|الأستاذ|المهندس|مهندس|الحاج|الحاجه|الحاجة|حاج|السيد|معرض|محل|شركة|شركه)\s*[/\\.\-:\s]\s*)+/gi,
      ''
    )
    .replace(/[^\u0600-\u06FFa-zA-Z\s]/g, ' ');
  return normalizeArabicName(stripped)
    // Collapse Arabic compound prefixes so "خالد عبد الله" == "خالد عبدالله" and "ابو العز" == "ابوالعز"
    .replace(/(^|\s)عبد\s+(?=[\u0621-\u064A]{2,})/g, '$1عبد')
    .replace(/(^|\s)ابو\s+(?=[\u0621-\u064A]{2,})/g, '$1ابو')
    .replace(/\s+/g, ' ')
    .trim();
}

const GENERIC_FIRST_NAMES = new Set(['محمد', 'احمد', 'محمود', 'علي', 'حسن', 'حسين', 'خالد', 'طارق', 'ياسر', 'علاء', 'سيد', 'ابراهيم', 'مصطفي', 'عمرو', 'عمر', 'ايمن', 'هاني', 'وليد', 'شريف', 'سمير', 'تامر', 'كريم', 'عبد', 'ابو', 'تبع']);

function isSingleGenericName(norm: string): boolean {
  const tokens = norm.split(/\s+/).filter((t) => t.length >= 2);
  return tokens.length === 1 && GENERIC_FIRST_NAMES.has(tokens[0]);
}

export function findMatchingCustomer(
  customers: ErpCustomer[],
  name: string,
  phone = '',
  aliases?: Record<string, CustomerAliasEntry>
): ErpCustomer | null {
  if (!customers.length) return null;

  const cleanPhone = (phone || '').replace(/\D/g, '');
  if (cleanPhone.length >= 10) {
    const tail = cleanPhone.slice(-10);
    const byPhone = customers.find((c) => (c.phone || '').replace(/\D/g, '').includes(tail));
    if (byPhone) return byPhone;
  }

  const rawNorm = normalizeArabicName(name);
  const target = cleanCustomerForMatch(name) || rawNorm;

  // 1. Learned Alias check first (highest priority after exact phone!)
  if (aliases) {
    let alias = aliases[rawNorm] || aliases[target];
    if (!alias && target) {
      for (const [k, v] of Object.entries(aliases)) {
        const ck = cleanCustomerForMatch(k);
        if (ck && ck === target) {
          alias = v;
          break;
        }
      }
    }
    if (alias) {
      if (alias.erpId) {
        const byId = customers.find((c) => c.id === alias.erpId);
        if (byId) return byId;
      }
      const aliasClean = cleanCustomerForMatch(alias.erpName);
      const aliasNorm = normalizeArabicName(alias.erpName);
      const byAliasName = customers.find(
        (c) => cleanCustomerForMatch(c.name) === aliasClean || normalizeArabicName(c.name) === aliasNorm
      );
      if (byAliasName) return byAliasName;
    }
  }

  if (!target || target.length < 3) return null;

  // 2. Exact normalized match
  const exact = customers.find((c) => {
    const cn = cleanCustomerForMatch(c.name) || normalizeArabicName(c.name);
    return cn === target || (rawNorm && normalizeArabicName(c.name) === rawNorm);
  });
  if (exact) return exact;

  // 3. Substring match (avoid matching single generic names like "محمد" or "خالد" on EITHER side!)
  const targetTokens = target.split(/\s+/).filter((t) => t.length >= 2);
  const isTargetSingleGeneric = isSingleGenericName(target);
  if (!isTargetSingleGeneric) {
    const sub = customers.find((c) => {
      const cn = cleanCustomerForMatch(c.name) || normalizeArabicName(c.name);
      if (!cn || cn.length < 3) return false;
      if (isSingleGenericName(cn)) return false;
      return cn.includes(target) || target.includes(cn);
    });
    if (sub) return sub;
  }

  // 4. Token-overlap match (requires >= 2 matching tokens with at least 1 non-generic surname/distinct token)
  if (targetTokens.length >= 2) {
    let bestCust: ErpCustomer | null = null;
    let bestScore = 0;
    for (const c of customers) {
      const cn = cleanCustomerForMatch(c.name) || normalizeArabicName(c.name);
      const cTokens = new Set(cn.split(/\s+/).filter((t) => t.length >= 2));
      const matched = targetTokens.filter((t) => cTokens.has(t));
      const hasDistinct = matched.some((t) => !GENERIC_FIRST_NAMES.has(t) && t.length >= 3);
      if (matched.length >= 2 && hasDistinct) {
        const score = matched.length / Math.max(targetTokens.length, cTokens.size);
        if (score > bestScore) {
          bestScore = score;
          bestCust = c;
        }
      }
    }
    if (bestCust && bestScore >= 0.45) return bestCust;
  }

  return null;
}
