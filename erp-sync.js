const fs = require('fs');
const path = require('path');

const CACHE_FILE = path.join(__dirname, 'data', 'erp_cache.json');
const ENV_FILE = path.join(__dirname, '.env');

function loadEnvVars() {
  const vars = {
    SUPABASE_URL: process.env.SUPABASE_URL || '',
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  };
  if (fs.existsSync(ENV_FILE)) {
    const lines = fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$/);
      if (m && !vars[m[1]]) {
        vars[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
      }
    }
  }
  return vars;
}

function normalizeArabicName(s) {
  return (s || '')
    .replace(/^(?:ا|أ|إ|آ|م|د|ك|الحاج|الحاجه|الحاجة|السيد|الاستاذ|الأستاذ|المهندس|شركة|شركه|محل|معرض)\s*[\/:\-\s]\s*/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\u0621-\u064Aa-zA-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * 100% READ-ONLY GET request to Supabase REST API.
 * Never performs POST, PUT, PATCH, or DELETE.
 */
async function supabaseReadOnlyGet(tableAndQuery) {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = loadEnvVars();
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('ERP credentials (.env) not configured on server');
  }
  const url = `${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/${tableAndQuery}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      Accept: 'application/json'
    }
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Supabase GET ${tableAndQuery} failed (${res.status}): ${errText.slice(0, 120)}`);
  }
  return res.json();
}

function getCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    }
  } catch (e) {}
  return {
    lastSyncAt: null,
    customers: [],
    products: [],
    inProgressInvoices: [],
    recentInvoices: [],
    collections: [],
    walletLedger: [],
    factoryPayments: [],
    officePayments: []
  };
}

async function syncFromERP() {
  const [customers, products, recentInvoices, collections, walletLedger, factoryPayments, officePayments] = await Promise.all([
    supabaseReadOnlyGet('customers?select=id,name,phone,address,opening_balance,current_balance&order=name.asc&limit=5000'),
    supabaseReadOnlyGet('products?select=*&limit=5000'),
    supabaseReadOnlyGet('invoices?select=id,serial,date,customer_id,customer_name,sales_rep,net_amount,delivery_status,status&is_deleted=is.false&order=date.desc&limit=1000')
      .catch(() => supabaseReadOnlyGet('invoices?select=id,serial,date,customer_id,customer_name,sales_rep,net_amount,delivery_status,status&deleted_at=is.null&order=date.desc&limit=1000')),
    supabaseReadOnlyGet('collections?select=id,date,customer_id,customer_name,invoice_serial,amount,method,employee,notes&order=date.desc&limit=1000').catch(() => []),
    supabaseReadOnlyGet('wallet_ledger?select=id,date,direction,category,counterparty,invoice_serial,amount,method,balance,notes&order=date.desc&limit=1000').catch(() => []),
    supabaseReadOnlyGet('factory_payments?select=id,date,amount,method,reference,notes&order=date.desc&limit=1000').catch(() => []),
    supabaseReadOnlyGet('office_payments?select=id,date,amount,category,method,reference,notes&order=date.desc&limit=1000').catch(() => [])
  ]);

  const inProgressInvoices = (recentInvoices || []).filter(
    i => i.status !== 'cancelled' && (i.delivery_status || 'delivered') === 'in_progress'
  );

  const cache = {
    lastSyncAt: new Date().toISOString(),
    customers: customers || [],
    products: products || [],
    inProgressInvoices,
    recentInvoices: recentInvoices || [],
    collections: collections || [],
    walletLedger: walletLedger || [],
    factoryPayments: factoryPayments || [],
    officePayments: officePayments || []
  };

  const dataDir = path.dirname(CACHE_FILE);
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2), 'utf8');

  return {
    success: true,
    lastSyncAt: cache.lastSyncAt,
    counts: {
      customers: cache.customers.length,
      products: cache.products.length,
      inProgressInvoices: cache.inProgressInvoices.length,
      recentInvoices: cache.recentInvoices.length,
      collections: cache.collections.length,
      walletLedger: cache.walletLedger.length,
      factoryPayments: cache.factoryPayments.length,
      officePayments: cache.officePayments.length
    }
  };
}

function getStatus() {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = loadEnvVars();
  const cache = getCache();
  return {
    configured: Boolean(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY),
    lastSyncAt: cache.lastSyncAt,
    counts: {
      customers: (cache.customers || []).length,
      products: (cache.products || []).length,
      inProgressInvoices: (cache.inProgressInvoices || []).length,
      recentInvoices: (cache.recentInvoices || []).length,
      collections: (cache.collections || []).length,
      walletLedger: (cache.walletLedger || []).length,
      factoryPayments: (cache.factoryPayments || []).length,
      officePayments: (cache.officePayments || []).length
    }
  };
}

function findMatchingCustomer(name, phone = '') {
  const cache = getCache();
  const customers = cache.customers || [];
  if (!customers.length) return null;

  const cleanPhone = (phone || '').replace(/\D/g, '');
  if (cleanPhone.length >= 10) {
    const byPhone = customers.find(c => (c.phone || '').replace(/\D/g, '').includes(cleanPhone.slice(-10)));
    if (byPhone) return byPhone;
  }

  const target = normalizeArabicName(name);
  if (!target || target.length < 3) return null;

  let match = customers.find(c => normalizeArabicName(c.name) === target);
  if (match) return match;

  match = customers.find(c => {
    const cn = normalizeArabicName(c.name);
    return cn && (cn.includes(target) || target.includes(cn));
  });
  return match || null;
}

module.exports = {
  syncFromERP,
  getCache,
  getStatus,
  findMatchingCustomer,
  normalizeArabicName
};
