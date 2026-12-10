import { cleanCustomerForMatch, findMatchingCustomer, loadErpCache } from '../lib/erp-client';
import { getSettings } from '../lib/supabase';
import { normalizeArabicName, round2, toCairoYMD } from '../parsers/normalize';
import { extractCashDepositFromText } from '../parsers/order-parser';
import { db } from '../repositories/db';
import { computeArbitrationScorecard } from './arbitration';
import {
  discoverDistributorSuggestions,
  findDistributorForCustomer,
  isDistributorCustomer,
} from './distributors';
import {
  ArbitrationDecisionRecord,
  AuditDismissedEntry,
  AuditResolutionEntry,
  BotOrder,
  BotOutflow,
  BotReceiptAudit,
  BotTransfer,
  CustomerAliasEntry,
  DistributorGroup,
  ErpReturn,
  ErpSyncCache,
  SmartAuditRules,
} from '../types/models';

const AMOUNT_TOLERANCE = 10;

const DEFAULT_IGNORED_COUNTERPARTIES = ['المصنع', 'محمد ابو العز', 'محمد عادل'];

const DEFAULT_AUDIT_SMART_RULES: SmartAuditRules = {
  amountToleranceEgp: 10,
  autoExemptFreeOrders: true,
  freeOrderKeywords: [
    'كتالوج', 'كتالوجات', 'كارتلة', 'كارتله', 'كارتلات',
    'عينة', 'عينه', 'عينات', 'هدية', 'هديه', 'هدايا',
    'بروشور', 'ستاند', 'دعاية', 'دعايه', 'بدل تالف', 'تعويض',
    'مجانا', 'مجاناً', 'بدون تحصيل',
  ],
  autoMatchDeposits: true,
  depositLookbackDays: 10,
  depositLookaheadDays: 2,
  ignoreStatusOnlyMismatch: false,
  ignoredCounterparties: DEFAULT_IGNORED_COUNTERPARTIES,
  dailyDigestEnabled: true,
  dailyDigestHourCairo: 18,
  customRules: [],
};

export function isIgnoredInternalCounterparty(
  rawName: string,
  rules: Pick<SmartAuditRules, 'ignoredCounterparties' | 'customRules'>
): boolean {
  const cleaned = cleanCustomerForMatch(rawName);
  if (!cleaned) return false;
  const list = [
    ...(rules.ignoredCounterparties || DEFAULT_IGNORED_COUNTERPARTIES),
    ...(rules.customRules || [])
      .filter((r) => r.ruleType === 'ignore_counterparty' && r.pattern)
      .map((r) => r.pattern),
  ];
  for (const item of list) {
    const ci = cleanCustomerForMatch(item);
    if (ci && cleaned === ci) return true;
  }
  return false;
}

export function isFreeSampleOrCatalogOrder(order: BotOrder, rules: SmartAuditRules): string | null {
  if (!rules.autoExemptFreeOrders) return null;
  if ((Number(order.collection_amount) || 0) > 0) return null;

  const combined = [
    order.raw_part1 || '',
    order.raw_part2 || '',
    order.customer_name || '',
    ...(order.items || []).map((i) => `${i.description || ''} ${i.raw || ''}`),
    ...(order.gifts || []),
    ...(order.notes || []),
  ].join(' ');
  const normCombined = normalizeArabicName(combined);
  if (!normCombined) return null;

  for (const kw of rules.freeOrderKeywords || []) {
    const normKw = normalizeArabicName(kw);
    if (normKw && normKw.length >= 2 && normCombined.includes(normKw)) {
      return kw;
    }
  }
  for (const cr of rules.customRules || []) {
    if (cr.ruleType === 'free_keyword' && cr.pattern) {
      const normP = normalizeArabicName(cr.pattern);
      if (normP && normCombined.includes(normP)) return cr.pattern;
    }
    if (cr.ruleType === 'customer_exempt' && cr.pattern) {
      const normP = normalizeArabicName(cr.pattern);
      const normCust = normalizeArabicName(order.customer_name || '');
      if (normP && normCust && (normCust.includes(normP) || normP.includes(normCust))) return cr.pattern;
    }
  }
  return null;
}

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

export function isOfficeWalletTransfer(
  t: Pick<BotTransfer, 'recipient' | 'account_type'> & Partial<Pick<BotTransfer, 'method_key' | 'method'>>
): boolean {
  const r = (t.recipient || '').toLowerCase();
  const acc = (t.account_type || '').toLowerCase();
  const mk = (t.method_key || '').toLowerCase();
  const md = (t.method || '').toLowerCase();
  if (
    r.includes('أبو العز') ||
    r.includes('ابو العز') ||
    r.includes('عادل') ||
    r.includes('مصنع') ||
    r.includes('خزين') ||
    r.includes('نقد') ||
    acc.includes('خزين') ||
    acc.includes('نقد') ||
    mk === 'نقدي' ||
    mk === 'شيك' ||
    md.includes('نقد') ||
    md.includes('شيك')
  ) {
    return false;
  }
  if (acc.startsWith('محفظة_المكتب')) return true;
  return r.includes('محفظة المكتب') || /فو?ا?د[ا]?فون\s*(?:كاش|1|2)/i.test(r);
}

export function isOfficeWalletOutflow(
  o: Pick<BotOutflow, 'channel' | 'sender' | 'type' | 'notes'> & Partial<Pick<BotOutflow, 'method_key'>>
): boolean {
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
  if ((ch.includes('خزين') || (o.method_key || '') === 'نقدي') && !tp.includes('إكرامية')) {
    return false;
  }
  return (
    ch.includes('مكتب') ||
    /فو?ا?د[ا]?فون\s*(?:كاش|1|2)/i.test(ch) ||
    tp.includes('إكرامية') ||
    tp.includes('نقدي')
  );
}

type ChannelBucket = 'office_wallet' | 'factory_bank' | 'rep_account' | 'cash' | 'other';

function classifyBotTransferBucket(t: Pick<BotTransfer, 'recipient' | 'method' | 'account_type'>): ChannelBucket {
  if (isOfficeWalletTransfer(t)) return 'office_wallet';
  const r = `${t.recipient || ''} ${t.method || ''} ${t.account_type || ''}`.toLowerCase();
  if (r.includes('مصنع') || r.includes('بنكي')) return 'factory_bank';
  if (r.includes('أبو العز') || r.includes('ابو العز') || r.includes('عادل')) return 'rep_account';
  if (r.includes('نقد') || r.includes('خزين')) return 'cash';
  return 'other';
}

function classifyErpCollectionBucket(method?: string | null): ChannelBucket {
  const m = String(method || '').toLowerCase().trim();
  if (m === 'vodafone' || m === 'wallet_factory') return 'office_wallet';
  if (m === 'bank_factory') return 'factory_bank';
  if (m === 'bank') return 'rep_account';
  if (m === 'cash' || m === 'cash_factory') return 'cash';
  return 'other';
}

function isChannelConflict(botBucket: ChannelBucket, erpBucket: ChannelBucket): boolean {
  if (botBucket === 'other' || erpBucket === 'other') return false;
  // Critical financial conflict: office wallet vs non-wallet, or bank vs cash!
  if (botBucket === 'office_wallet' && erpBucket !== 'office_wallet') return true;
  if (erpBucket === 'office_wallet' && botBucket !== 'office_wallet') return true;
  if ((botBucket === 'factory_bank' || botBucket === 'rep_account') && erpBucket === 'cash') return true;
  return false;
}

function isOrderMarkedCancelledInText(o: Pick<BotOrder, 'customer_name' | 'raw_part1' | 'notes'>): boolean {
  const text = `${o.customer_name || ''} ${o.raw_part1 || ''} ${(o.notes || []).join(' ')}`;
  return /(?:^|\s)(?:لاغي|لاغى|ملغي|ملغى)(?:\s|$)/i.test(text);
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
  aliases?: Record<string, CustomerAliasEntry>;
  resolutions?: Record<string, AuditResolutionEntry>;
  dismissed?: Record<string, AuditDismissedEntry>;
  includeCashCollections?: boolean;
  receiptAudits?: BotReceiptAudit[];
  arbitrationLog?: ArbitrationDecisionRecord[];
  smartRules?: SmartAuditRules;
}

export function computeCrossAudit(input: CrossAuditInput) {
  const todayYMD = toCairoYMD(new Date());
  const from = input.fromYMD || '2026-11-01';
  const to = input.toYMD || todayYMD;
  const toPlus1 = addDaysYMD(to, 1);
  const aliases = input.aliases || {};
  const resolutions = input.resolutions || {};
  const dismissed = input.dismissed || {};
  const includeCash = Boolean(input.includeCashCollections);
  const rules: SmartAuditRules = {
    ...DEFAULT_AUDIT_SMART_RULES,
    ...(input.smartRules || {}),
    freeOrderKeywords:
      input.smartRules?.freeOrderKeywords && input.smartRules.freeOrderKeywords.length > 0
        ? input.smartRules.freeOrderKeywords
        : DEFAULT_AUDIT_SMART_RULES.freeOrderKeywords,
    ignoredCounterparties: Array.isArray(input.smartRules?.ignoredCounterparties)
      ? input.smartRules!.ignoredCounterparties
      : DEFAULT_AUDIT_SMART_RULES.ignoredCounterparties,
    customRules: input.smartRules?.customRules || [],
  };
  const tol = typeof rules.amountToleranceEgp === 'number' && rules.amountToleranceEgp >= 0 ? rules.amountToleranceEgp : AMOUNT_TOLERANCE;

  // Fast receipt audit lookup by linked_record_id or whatsapp_msg_id for side-by-side arbitration cards
  const receiptByRecordId = new Map<string, BotReceiptAudit>();
  const receiptByMsgId = new Map<string, BotReceiptAudit>();
  for (const r of input.receiptAudits || []) {
    if (r.linked_record_id && !receiptByRecordId.has(r.linked_record_id)) {
      receiptByRecordId.set(r.linked_record_id, r);
    }
    if (r.whatsapp_msg_id && !receiptByMsgId.has(r.whatsapp_msg_id)) {
      receiptByMsgId.set(r.whatsapp_msg_id, r);
    }
  }
  const findReceiptEvidence = (recordId?: string | null, msgId?: string | null) => {
    const r = (recordId ? receiptByRecordId.get(recordId) : undefined) || (msgId ? receiptByMsgId.get(msgId) : undefined);
    if (!r) return null;
    return {
      id: r.id,
      storagePath: r.storage_path || '',
      referenceNumber: r.reference_number || r.vision?.referenceNumber || '',
      visionAmount: typeof r.vision?.amount === 'number' ? r.vision.amount : null,
      visionChannel: r.vision?.detectedChannel || r.vision?.detectedMethod || '',
      auditStatus: r.audit_status || 'pending',
      issues: r.issues || [],
    };
  };

  const erpCustomers = input.erpCache.customers || [];
  const erpCustById = new Map(erpCustomers.map((c) => [c.id, c]));
  const erpReturns: ErpReturn[] = input.erpCache.returns || [];

  const resolveCustomer = (rawName: string, rawPhone = '', explicitErpId?: string | null) => {
    if (explicitErpId && erpCustById.has(explicitErpId)) {
      const c = erpCustById.get(explicitErpId)!;
      return {
        key: `erp:${c.id}`,
        erpId: c.id,
        name: c.name,
        rawName: rawName || c.name,
        currentBalance: Number(c.current_balance) || 0,
      };
    }
    const match = findMatchingCustomer(erpCustomers, rawName, rawPhone, aliases);
    if (match) {
      return {
        key: `erp:${match.id}`,
        erpId: match.id,
        name: match.name,
        rawName: rawName || match.name,
        currentBalance: Number(match.current_balance) || 0,
      };
    }
    return {
      key: `bot:${normalizeArabicName(rawName)}`,
      erpId: null,
      name: rawName || 'غير معروف',
      rawName: rawName || 'غير معروف',
      currentBalance: null as number | null,
    };
  };

  const findRelatedReturn = (customerKey: string, ymd: string): ErpReturn | null => {
    for (const r of erpReturns) {
      const rYmd = toCairoYMD(r.date);
      if (daysDiff(ymd, rYmd) > 14) continue;
      const rMeta = resolveCustomer(r.customer_name || '', '', r.customer_id);
      if (rMeta.key === customerKey) return r;
    }
    return null;
  };

  // Pre-index non-cancelled WhatsApp transfers & ALL ERP collections (incl. cash) for 3-source Deposit Reconciliation
  const signedDaysDiff = (targetYmd: string, refYmd: string): number => {
    if (!targetYmd || !refYmd) return 999;
    const a = new Date(`${targetYmd}T00:00:00Z`).getTime();
    const b = new Date(`${refYmd}T00:00:00Z`).getTime();
    return Math.round((a - b) / (24 * 60 * 60 * 1000));
  };

  const depositTrfByCust = new Map<string, Array<{ amount: number; ymd: string; label: string }>>();
  for (const t of input.transfers || []) {
    if (t.status === 'ملغي') continue;
    const amt = round2(Number(t.amount) || 0);
    if (amt <= 0) continue;
    const tYmd = toCairoYMD(t.message_ts || t.created_at);
    const tMeta = resolveCustomer(t.customer_name || '');
    const arr = depositTrfByCust.get(tMeta.key) || [];
    arr.push({ amount: amt, ymd: tYmd, label: `تحويل واتساب ${t.id} بتاريخ ${tYmd}` });
    depositTrfByCust.set(tMeta.key, arr);
  }

  const depositColByCust = new Map<string, Array<{ amount: number; ymd: string; label: string }>>();
  for (const c of input.erpCache.collections || []) {
    const amt = round2(Number(c.amount) || 0);
    if (amt <= 0) continue;
    const cYmd = toCairoYMD(c.date);
    const cMeta = resolveCustomer(c.customer_name || '', '', c.customer_id);
    const arr = depositColByCust.get(cMeta.key) || [];
    arr.push({ amount: amt, ymd: cYmd, label: `تحصيل ERP (${c.method || 'نقدي'}) بتاريخ ${cYmd}` });
    depositColByCust.set(cMeta.key, arr);
  }

  const findOrderDepositMatch = (
    bo: { raw_part1: string; raw_part2: string; ymd: string; cMeta: { key: string }; collection_amount: number },
    erpAmt: number
  ): { amount: number; sourceLabel: string } | null => {
    if (!rules.autoMatchDeposits || erpAmt <= 0) return null;
    const botAmt = round2(Number(bo.collection_amount) || 0);
    const shortfall = round2(erpAmt - botAmt);
    if (shortfall <= tol) return null;

    // Source 1: Inline deposit written directly inside the WhatsApp order text
    const inlineCashDeposit = extractCashDepositFromText(`${bo.raw_part1 || ''}\n${bo.raw_part2 || ''}`);
    if (inlineCashDeposit > 0 && Math.abs(botAmt + inlineCashDeposit - erpAmt) <= tol) {
      return { amount: inlineCashDeposit, sourceLabel: 'عربون نقدي مذكور بنص الطلبية' };
    }

    const minDelta = -(rules.depositLookbackDays ?? 10);
    const maxDelta = rules.depositLookaheadDays ?? 2;

    const matchFromPool = (pool: Array<{ amount: number; ymd: string; label: string }> | undefined) => {
      if (!pool || !pool.length) return null;
      const nearby = pool.filter((p) => {
        const delta = signedDaysDiff(p.ymd, bo.ymd);
        return delta >= minDelta && delta <= maxDelta;
      });
      // Single deposit match (within ±tol)
      for (const p of nearby) {
        if (Math.abs(botAmt + p.amount - erpAmt) <= tol) {
          return { amount: p.amount, sourceLabel: p.label };
        }
      }
      // Pair of deposits match (within ±tol)
      for (let i = 0; i < nearby.length; i++) {
        for (let j = i + 1; j < nearby.length; j++) {
          const sum = round2(nearby[i].amount + nearby[j].amount);
          if (Math.abs(botAmt + sum - erpAmt) <= tol) {
            return { amount: sum, sourceLabel: `${nearby[i].label} + ${nearby[j].label}` };
          }
        }
      }
      return null;
    };

    // Source 2: Nearby WhatsApp transfers for same customer
    const waHit = matchFromPool(depositTrfByCust.get(bo.cMeta.key));
    if (waHit) return waHit;

    // Source 3: Nearby ERP collections (cash / vodafone / bank / instapay) for same customer
    const erpHit = matchFromPool(depositColByCust.get(bo.cMeta.key));
    if (erpHit) return erpHit;

    return null;
  };

  const attachResolution = (row: Record<string, unknown>, auditKey: string) => {
    const res = resolutions[auditKey];
    const dis = dismissed[auditKey];
    return {
      ...row,
      auditKey,
      isResolved: Boolean(res),
      resolvedNote: res?.note || '',
      resolvedAt: res?.resolvedAt || null,
      isDismissed: Boolean(dis),
      dismissedNote: dis?.note || '',
      dismissedAt: dis?.dismissedAt || null,
      dismissedBy: dis?.dismissedBy || '',
    };
  };

  // ============================================================================
  // 1. ORDERS vs ERP INVOICES (Two-Pass Exact-First + Cross-Name Suggestion)
  // ============================================================================
  const botOrders = input.orders
    .filter((o) => o.status !== 'ملغي')
    .map((o) => ({
      ...o,
      ymd: toCairoYMD(o.message_ts || o.created_at),
      cMeta: resolveCustomer(o.customer_name, o.phone),
      looksCancelled: isOrderMarkedCancelledInText(o),
    }))
    .filter((o) => o.ymd >= from && o.ymd <= to);

  const erpInvoicesPool = (input.erpCache.recent_invoices || [])
    .filter((inv) => inv.status !== 'cancelled')
    .map((inv) => ({
      ...inv,
      ymd: toCairoYMD(inv.date),
      cMeta: resolveCustomer(inv.customer_name || '', '', inv.customer_id),
    }))
    .filter((inv) => inv.ymd >= from && inv.ymd <= toPlus1);

  const usedBotOrderIds = new Set<string>();
  const usedErpInvIds = new Set<string>();
  const ordersAuditRows: Array<Record<string, unknown>> = [];

  const buildOrderRow = (
    bo: (typeof botOrders)[number],
    best: (typeof erpInvoicesPool)[number],
    opts: { viaDistributor?: string | null; suggested?: boolean } = {}
  ) => {
    const botAmt = round2(Number(bo.collection_amount) || 0);
    const botStatus = bo.status === 'قيد التشغيل' ? 'in_progress' : 'delivered';
    const erpAmt = round2(Number(best.net_amount) || 0);
    const erpDeliv = (best.delivery_status || 'delivered') === 'in_progress' ? 'in_progress' : 'delivered';
    const erpStatusLabel = erpDeliv === 'in_progress' ? 'قيد التشغيل' : 'تم التسليم';

    const depositMatch = !opts.suggested ? findOrderDepositMatch(bo, erpAmt) : null;
    const effectiveBotAmt = depositMatch ? round2(botAmt + depositMatch.amount) : botAmt;
    const diff = round2(effectiveBotAmt - erpAmt);

    let auditStatus = 'matched';
    const notes: string[] = [];
    if (depositMatch) {
      notes.push(`شامل عربون (${depositMatch.amount.toLocaleString('en-US')} ج.م — ${depositMatch.sourceLabel})`);
    }

    if (opts.suggested) {
      auditStatus = 'suggested_match';
      notes.push(
        `تطابق محتمل بالمبلغ والتاريخ (اسم البوت: "${bo.customer_name}" ↔ اسم ERP: "${best.cMeta.name}") — يمكنك حفظه كاسم مستعار`
      );
    } else if (botAmt === 0 && erpAmt > 0 && !depositMatch) {
      auditStatus = 'missing_bot_amount';
      notes.push(`مبلغ التحصيل غير مسجل بالبوت (Part 2 ناقص) بينما الفاتورة بالـ ERP = ${erpAmt} ج.م`);
    } else if (Math.abs(diff) > tol) {
      auditStatus = 'amount_mismatch';
      const relRet = findRelatedReturn(bo.cMeta.key, bo.ymd);
      if (relRet && Math.abs(Math.abs(diff) - (Number(relRet.amount) || 0)) <= 20) {
        notes.push(`فرق ${diff} ج.م يتطابق مع مرتجع بالـ ERP بقيمة ${relRet.amount} ج.م بتاريخ ${relRet.date}`);
      } else if (relRet) {
        notes.push(`فرق ${diff} ج.م (ملاحظة: يوجد مرتجع للعميل بالـ ERP بقيمة ${relRet.amount} ج.م بتاريخ ${relRet.date})`);
      } else if (bo.cMeta.currentBalance !== null && bo.cMeta.currentBalance < -50 && botAmt < erpAmt) {
        notes.push(`فرق ${diff} ج.م (قد يكون بسبب خصم عربون/رصيد مقدم بالـ ERP)`);
      } else {
        notes.push(`فرق مبلغ بمقدار ${diff} ج.م بين تحصيل البوت وصافي فاتورة الـ ERP`);
      }
    } else if (botStatus !== erpDeliv && !rules.ignoreStatusOnlyMismatch) {
      auditStatus = 'status_mismatch';
      notes.push(
        `المبلغ متطابق${diff !== 0 ? ` (فرق تقريب ${diff} ج.م ضمن السماح ±${tol} ج.م)` : ''} ولكن الحالة مختلفة (البوت: ${bo.status} / الـ ERP: ${erpStatusLabel})`
      );
    } else {
      notes.push(diff !== 0 ? `متطابق (فرق تقريب بسيط ${diff} ج.م ضمن السماح ±${tol} ج.م)` : 'متطابق');
    }

    if (best.ymd > bo.ymd) notes.push(`إدخال اليوم التالي بالـ ERP (${best.ymd})`);
    if (opts.viaDistributor) notes.push(`مطابق عبر الموزع (${opts.viaDistributor})`);
    if (bo.looksCancelled) notes.push('⚠️ الاسم/النص يحتوي على كلمة "لاغي"');

    const erpSerial = best.serial || best.id;
    const erpIsKnownDistributor = (input.distributorGroups || []).some((g) =>
      isDistributorCustomer(best.cMeta.name, g.distributor)
    );
    return attachResolution(
      {
        auditStatus,
        ymd: bo.ymd,
        customerName: opts.suggested ? `${bo.customer_name} ↔ ${best.cMeta.name}` : bo.cMeta.name,
        botCustomerRaw: bo.customer_name,
        erpCustomerName: best.cMeta.name,
        erpCustomerId: best.cMeta.erpId,
        erpIsKnownDistributor,
        botId: bo.id,
        botDate: bo.message_date,
        botAmount: botAmt,
        botStatus: bo.status,
        botSender: bo.sender_name || bo.sender || '',
        botPhone: bo.phone || '',
        botItems: bo.items || [],
        botRawText: [bo.raw_part1, bo.raw_part2].filter(Boolean).join('\n---\n'),
        erpRecordId: best.id,
        erpSerial,
        erpDate: best.date,
        erpAmount: erpAmt,
        erpStatus: erpStatusLabel,
        erpCreatedBy: best.created_by || best.sales_rep || '',
        erpSalesRep: best.sales_rep || '',
        diff,
        note: notes.join(' • '),
      },
      `ord:${bo.id}:${erpSerial}`
    );
  };

  // PASS 1: Exact/Tolerance Same-Customer Matches FIRST (including deposit-adjusted matches!)
  const exactOrderPairs: Array<{ bo: (typeof botOrders)[number]; inv: (typeof erpInvoicesPool)[number]; dDay: number; dAmt: number }> = [];
  for (const bo of botOrders) {
    const botAmt = Number(bo.collection_amount) || 0;
    for (const inv of erpInvoicesPool) {
      if (inv.cMeta.key !== bo.cMeta.key) continue;
      const dDay = daysDiff(bo.ymd, inv.ymd);
      if (dDay > 3) continue;
      const invAmt = Number(inv.net_amount) || 0;
      const dAmt = Math.abs(invAmt - botAmt);
      if (botAmt > 0 && dAmt <= tol) {
        exactOrderPairs.push({ bo, inv, dDay, dAmt });
      } else {
        const dep = findOrderDepositMatch(bo, invAmt);
        if (dep) {
          exactOrderPairs.push({ bo, inv, dDay, dAmt: Math.abs(invAmt - (botAmt + dep.amount)) });
        }
      }
    }
  }
  exactOrderPairs.sort((a, b) => (a.dDay !== b.dDay ? a.dDay - b.dDay : a.dAmt - b.dAmt));
  for (const pair of exactOrderPairs) {
    if (usedBotOrderIds.has(pair.bo.id) || usedErpInvIds.has(pair.inv.id)) continue;
    usedBotOrderIds.add(pair.bo.id);
    usedErpInvIds.add(pair.inv.id);
    ordersAuditRows.push(buildOrderRow(pair.bo, pair.inv));
  }

  // PASS 2: Distributor Exact/Tolerance Matches
  for (const bo of botOrders) {
    if (usedBotOrderIds.has(bo.id)) continue;
    const botAmt = Number(bo.collection_amount) || 0;
    if (botAmt <= 0) continue;
    const distInfo =
      findDistributorForCustomer(bo.cMeta.name, input.distributorGroups) ||
      findDistributorForCustomer(bo.customer_name, input.distributorGroups);
    if (!distInfo) continue;

    const distCandidates = erpInvoicesPool
      .filter(
        (inv) =>
          !usedErpInvIds.has(inv.id) &&
          isDistributorCustomer(inv.cMeta.name, distInfo.distributor) &&
          daysDiff(bo.ymd, inv.ymd) <= 3 &&
          Math.abs((Number(inv.net_amount) || 0) - botAmt) <= tol
      )
      .sort((a, b) => daysDiff(bo.ymd, a.ymd) - daysDiff(bo.ymd, b.ymd));

    if (distCandidates.length) {
      const best = distCandidates[0];
      usedBotOrderIds.add(bo.id);
      usedErpInvIds.add(best.id);
      ordersAuditRows.push(buildOrderRow(bo, best, { viaDistributor: distInfo.distributor }));
    }
  }

  // PASS 3: Remaining Same-Customer Orders (missing_bot_amount or amount_mismatch) — globally sorted by closest day/amount
  const mismatchOrderPairs: Array<{ bo: (typeof botOrders)[number]; inv: (typeof erpInvoicesPool)[number]; dDay: number; dAmt: number }> = [];
  for (const bo of botOrders) {
    if (usedBotOrderIds.has(bo.id)) continue;
    const botAmt = Number(bo.collection_amount) || 0;
    for (const inv of erpInvoicesPool) {
      if (usedErpInvIds.has(inv.id)) continue;
      if (inv.cMeta.key !== bo.cMeta.key) continue;
      const dDay = daysDiff(bo.ymd, inv.ymd);
      if (dDay > 3) continue;
      const dAmt = Math.abs((Number(inv.net_amount) || 0) - botAmt);
      mismatchOrderPairs.push({ bo, inv, dDay, dAmt });
    }
  }
  mismatchOrderPairs.sort((a, b) => (a.dDay !== b.dDay ? a.dDay - b.dDay : a.dAmt - b.dAmt));
  for (const pair of mismatchOrderPairs) {
    if (usedBotOrderIds.has(pair.bo.id) || usedErpInvIds.has(pair.inv.id)) continue;
    usedBotOrderIds.add(pair.bo.id);
    usedErpInvIds.add(pair.inv.id);
    ordersAuditRows.push(buildOrderRow(pair.bo, pair.inv));
  }

  // PASS 4: Cross-Name Suggested Matches (Same Day ±1 & Exact Amount ±tol across different names!)
  const suggestedOrderPairs: Array<{ bo: (typeof botOrders)[number]; inv: (typeof erpInvoicesPool)[number]; dDay: number; dAmt: number }> = [];
  for (const bo of botOrders) {
    if (usedBotOrderIds.has(bo.id)) continue;
    const botAmt = Number(bo.collection_amount) || 0;
    if (botAmt < 50) continue;
    for (const inv of erpInvoicesPool) {
      if (usedErpInvIds.has(inv.id)) continue;
      const dDay = daysDiff(bo.ymd, inv.ymd);
      if (dDay > 1) continue;
      const dAmt = Math.abs((Number(inv.net_amount) || 0) - botAmt);
      if (dAmt <= tol) {
        suggestedOrderPairs.push({ bo, inv, dDay, dAmt });
      }
    }
  }
  suggestedOrderPairs.sort((a, b) => (a.dDay !== b.dDay ? a.dDay - b.dDay : a.dAmt - b.dAmt));
  for (const pair of suggestedOrderPairs) {
    if (usedBotOrderIds.has(pair.bo.id) || usedErpInvIds.has(pair.inv.id)) continue;
    usedBotOrderIds.add(pair.bo.id);
    usedErpInvIds.add(pair.inv.id);
    ordersAuditRows.push(buildOrderRow(pair.bo, pair.inv, { suggested: true }));
  }

  // Remaining unmatched Bot orders
  for (const bo of botOrders) {
    if (usedBotOrderIds.has(bo.id)) continue;
    const botAmt = round2(Number(bo.collection_amount) || 0);
    const distInfo =
      findDistributorForCustomer(bo.cMeta.name, input.distributorGroups) ||
      findDistributorForCustomer(bo.customer_name, input.distributorGroups);

    const freeKeywordHit = isFreeSampleOrCatalogOrder(bo, rules);
    const auditStatus = bo.looksCancelled
      ? 'cancelled_unmarked'
      : freeKeywordHit
        ? 'matched'
        : 'missing_in_erp';
    const note = bo.looksCancelled
      ? 'الطلبية مكتوب بها "لاغي" ولم تُغيّر حالتها إلى "ملغي" في البوت — يمكنك إلغاؤها بضغطة زر'
      : freeKeywordHit
        ? `معفى تلقائياً: طلبية مجانية (${freeKeywordHit}) بدون تحصيل — لا تتطلب فاتورة ERP`
        : distInfo
          ? `طلبية موجودة على الواتساب (تابع للموزع ${distInfo.distributor}) ولم يُعثر على فاتورة مطابقة بالـ ERP`
          : 'طلبية موجودة على الواتساب ولم تُسجل كفاتورة في الـ ERP';

    ordersAuditRows.push(
      attachResolution(
        {
          auditStatus,
          ymd: bo.ymd,
          customerName: bo.cMeta.name,
          botCustomerRaw: bo.customer_name,
          erpCustomerName: '',
          erpCustomerId: null,
          botId: bo.id,
          botDate: bo.message_date,
          botAmount: botAmt,
          botStatus: bo.status,
          botSender: bo.sender_name || bo.sender || '',
          botPhone: bo.phone || '',
          botItems: bo.items || [],
          botRawText: [bo.raw_part1, bo.raw_part2].filter(Boolean).join('\n---\n'),
          erpRecordId: null,
          erpSerial: '-',
          erpDate: '-',
          erpAmount: null,
          erpStatus: '-',
          erpCreatedBy: '',
          erpSalesRep: '',
          diff: botAmt,
          note,
        },
        `ord:${bo.id}:missing_erp`
      )
    );
  }

  // Remaining unmatched ERP invoices
  for (const inv of erpInvoicesPool) {
    if (inv.ymd < from || inv.ymd > to || usedErpInvIds.has(inv.id)) continue;
    const erpDeliv = (inv.delivery_status || 'delivered') === 'in_progress' ? 'قيد التشغيل' : 'تم التسليم';
    const isDist = input.distributorGroups.some((g) => isDistributorCustomer(inv.cMeta.name, g.distributor));
    const erpSerial = inv.serial || inv.id;
    ordersAuditRows.push(
      attachResolution(
        {
          auditStatus: 'missing_in_bot',
          ymd: inv.ymd,
          customerName: inv.cMeta.name,
          botCustomerRaw: '',
          erpCustomerName: inv.cMeta.name,
          erpCustomerId: inv.cMeta.erpId,
          botId: '-',
          botDate: '-',
          botAmount: null,
          botStatus: '-',
          botSender: '',
          botPhone: '',
          botItems: [],
          botRawText: '',
          erpRecordId: inv.id,
          erpSerial,
          erpDate: inv.date,
          erpAmount: round2(Number(inv.net_amount) || 0),
          erpStatus: erpDeliv,
          erpCreatedBy: inv.created_by || inv.sales_rep || '',
          erpSalesRep: inv.sales_rep || '',
          diff: -round2(Number(inv.net_amount) || 0),
          note: isDist
            ? 'فاتورة مسجلة باسم الموزع في الـ ERP — قد تخص أحد عملائه ولم تتطابق تلقائياً'
            : 'فاتورة مسجلة في الـ ERP ولم تُرصد في طلبيات البوت خلال الفترة',
        },
        `ord:missing_bot:${erpSerial}`
      )
    );
  }
  ordersAuditRows.sort((a, b) => String(b.ymd || '').localeCompare(String(a.ymd || '')));

  // ============================================================================
  // 2. TRANSFERS vs ERP COLLECTIONS (Two-Pass + Same-Day Grouping + Symmetric Cash & Internal Filters + Channel Audit)
  // ============================================================================
  const rawBotTransfers = input.transfers
    .filter((t) => {
      if (t.status === 'ملغي') return false;
      const cn = (t.customer_name || '').trim();
      return Boolean(cn && !isIgnoredInternalCounterparty(cn, rules));
    })
    .map((t) => ({
      ...t,
      ymd: toCairoYMD(t.message_ts || t.created_at),
      cMeta: resolveCustomer(t.customer_name, ''),
      bucket: classifyBotTransferBucket(t),
    }))
    .filter((t) => t.ymd >= from && t.ymd <= to);

  const excludedBotCashTrfs = rawBotTransfers.filter((t) => t.bucket === 'cash');
  const excludedBotCashCount = excludedBotCashTrfs.length;
  const excludedBotCashTotal = round2(excludedBotCashTrfs.reduce((s, t) => s + (Number(t.amount) || 0), 0));

  const allBotTransfers = includeCash
    ? rawBotTransfers
    : rawBotTransfers.filter((t) => t.bucket !== 'cash');

  const rawErpCollectionsAll = (input.erpCache.collections || [])
    .map((col) => ({
      ...col,
      ymd: toCairoYMD(col.date),
      cMeta: resolveCustomer(col.customer_name || '', '', col.customer_id),
      bucket: classifyErpCollectionBucket(col.method),
    }))
    .filter((col) => col.ymd >= from && col.ymd <= toPlus1);

  const excludedInternalCols = rawErpCollectionsAll.filter(
    (col) =>
      col.ymd <= to &&
      (isIgnoredInternalCounterparty(col.customer_name || '', rules) ||
        isIgnoredInternalCounterparty(col.cMeta.name || '', rules))
  );
  const excludedInternalCount = excludedInternalCols.length;

  const rawErpCollections = rawErpCollectionsAll.filter(
    (col) =>
      !isIgnoredInternalCounterparty(col.customer_name || '', rules) &&
      !isIgnoredInternalCounterparty(col.cMeta.name || '', rules)
  );

  const excludedCashCols = rawErpCollections.filter((c) => c.bucket === 'cash' && c.ymd <= to);
  const excludedCashCount = excludedCashCols.length;
  const excludedCashTotal = round2(excludedCashCols.reduce((s, c) => s + (Number(c.amount) || 0), 0));

  const erpCollectionsPool = includeCash
    ? rawErpCollections
    : rawErpCollections.filter((c) => c.bucket !== 'cash');

  const usedBotTrfIds = new Set<string>();
  const usedColIds = new Set<string>();
  const transfersAuditRows: Array<Record<string, unknown>> = [];

  const buildTransferRow = (
    bt: (typeof allBotTransfers)[number],
    best: (typeof erpCollectionsPool)[number],
    opts: { viaDistributor?: string | null; suggested?: boolean } = {}
  ) => {
    const botAmt = round2(Number(bt.amount) || 0);
    const erpAmt = round2(Number(best.amount) || 0);
    const diff = round2(botAmt - erpAmt);
    const amtMatched = Math.abs(diff) <= tol;
    const channelConflict = isChannelConflict(bt.bucket, best.bucket);

    let auditStatus = 'matched';
    const notes: string[] = [];

    if (opts.suggested) {
      auditStatus = 'suggested_match';
      notes.push(`تطابق محتمل بالمبلغ والتاريخ (اسم البوت: "${bt.customer_name}" ↔ اسم ERP: "${best.cMeta.name}")`);
    } else if (!amtMatched) {
      auditStatus = 'amount_mismatch';
      notes.push(`فرق مبلغ ${diff} ج.م بين تحصيل الواتساب والـ ERP`);
    } else if (channelConflict) {
      auditStatus = 'channel_mismatch';
      notes.push(`المبلغ متطابق ولكن قناة الدفع مختلفة (البوت: ${bt.recipient || bt.method} / الـ ERP: ${best.method || '-'})`);
    } else {
      notes.push(diff !== 0 ? `متطابق (فرق تقريب بسيط ${diff} ج.م)` : 'متطابق');
    }

    if (best.ymd > bt.ymd) notes.push(`إدخال اليوم التالي بالـ ERP (${best.ymd})`);
    if (opts.viaDistributor) notes.push(`مطابق عبر الموزع (${opts.viaDistributor})`);

    const erpId = best.invoice_serial || best.id.slice(0, 8);
    const erpIsKnownDistributor = (input.distributorGroups || []).some((g) =>
      isDistributorCustomer(best.cMeta.name, g.distributor)
    );
    return attachResolution(
      {
        auditStatus,
        ymd: bt.ymd,
        customerName: opts.suggested ? `${bt.customer_name} ↔ ${best.cMeta.name}` : bt.cMeta.name,
        botCustomerRaw: bt.customer_name,
        erpCustomerName: best.cMeta.name,
        erpCustomerId: best.cMeta.erpId,
        erpIsKnownDistributor,
        botId: bt.id,
        botDate: bt.message_date,
        botAmount: botAmt,
        botChannel: bt.recipient || bt.method,
        botSender: bt.sender_name || bt.sender || '',
        botRawText: bt.raw_text || '',
        receiptAudit: findReceiptEvidence(bt.id, bt.whatsapp_msg_id),
        erpRecordId: best.id,
        erpId,
        erpDate: best.date,
        erpAmount: erpAmt,
        erpMethod: best.method || '-',
        erpCreatedBy: best.employee || '',
        diff,
        note: notes.join(' • '),
      },
      `trf:${bt.id}:${best.id.slice(0, 8)}`
    );
  };

  // PASS 1: Exact/Tolerance 1-to-1 Matches FIRST
  const exactTrfPairs: Array<{ bt: (typeof allBotTransfers)[number]; col: (typeof erpCollectionsPool)[number]; chPen: number; dDay: number; dAmt: number }> = [];
  for (const bt of allBotTransfers) {
    const botAmt = Number(bt.amount) || 0;
    for (const col of erpCollectionsPool) {
      if (col.cMeta.key !== bt.cMeta.key) continue;
      const dDay = daysDiff(bt.ymd, col.ymd);
      if (dDay > 3) continue;
      const dAmt = Math.abs((Number(col.amount) || 0) - botAmt);
      if (dAmt <= tol) {
        const chPen = isChannelConflict(bt.bucket, col.bucket) ? 1 : 0;
        exactTrfPairs.push({ bt, col, chPen, dDay, dAmt });
      }
    }
  }
  exactTrfPairs.sort((a, b) => (a.chPen !== b.chPen ? a.chPen - b.chPen : a.dDay !== b.dDay ? a.dDay - b.dDay : a.dAmt - b.dAmt));
  for (const p of exactTrfPairs) {
    if (usedBotTrfIds.has(p.bt.id) || usedColIds.has(p.col.id)) continue;
    usedBotTrfIds.add(p.bt.id);
    usedColIds.add(p.col.id);
    transfersAuditRows.push(buildTransferRow(p.bt, p.col));
  }

  // PASS 2: Same-Customer Same-Day (±1d) Grouped Sum Matches (Many-to-One / Many-to-Many!)
  const remainingBotByCust = new Map<string, Array<(typeof allBotTransfers)[number]>>();
  for (const bt of allBotTransfers) {
    if (usedBotTrfIds.has(bt.id)) continue;
    const arr = remainingBotByCust.get(bt.cMeta.key) || [];
    arr.push(bt);
    remainingBotByCust.set(bt.cMeta.key, arr);
  }
  const remainingColByCust = new Map<string, Array<(typeof erpCollectionsPool)[number]>>();
  for (const col of erpCollectionsPool) {
    if (usedColIds.has(col.id)) continue;
    const arr = remainingColByCust.get(col.cMeta.key) || [];
    arr.push(col);
    remainingColByCust.set(col.cMeta.key, arr);
  }

  for (const [custKey, bList] of remainingBotByCust.entries()) {
    const cList = remainingColByCust.get(custKey);
    if (!cList || !cList.length) continue;

    // Group remaining bot transfers by day
    const bByDay = new Map<string, Array<(typeof allBotTransfers)[number]>>();
    for (const bt of bList) {
      const arr = bByDay.get(bt.ymd) || [];
      arr.push(bt);
      bByDay.set(bt.ymd, arr);
    }

    for (const [ymd, dayBots] of bByDay.entries()) {
      const activeBots = dayBots.filter((b) => !usedBotTrfIds.has(b.id));
      if (!activeBots.length) continue;
      const nearbyCols = cList.filter((c) => !usedColIds.has(c.id) && daysDiff(ymd, c.ymd) <= 1);
      if (!nearbyCols.length) continue;

      const botSum = round2(activeBots.reduce((s, b) => s + (Number(b.amount) || 0), 0));
      // Case 2a: Multiple bot transfers equal ONE ERP collection
      const singleHit = nearbyCols.find((c) => Math.abs((Number(c.amount) || 0) - botSum) <= tol);
      if (singleHit && activeBots.length >= 2) {
        activeBots.forEach((b) => usedBotTrfIds.add(b.id));
        usedColIds.add(singleHit.id);
        const diff = round2(botSum - (Number(singleHit.amount) || 0));
        transfersAuditRows.push(
          attachResolution(
            {
              auditStatus: 'matched',
              ymd,
              customerName: activeBots[0].cMeta.name,
              botCustomerRaw: activeBots[0].customer_name,
              erpCustomerName: singleHit.cMeta.name,
              erpCustomerId: singleHit.cMeta.erpId,
              botId: activeBots.map((b) => b.id).join(' + '),
              botDate: activeBots[0].message_date,
              botAmount: botSum,
              botChannel: Array.from(new Set(activeBots.map((b) => b.recipient || b.method))).join(' / '),
              botRawText: activeBots.map((b) => `[${b.id}: ${b.amount}]\n${b.raw_text || ''}`).join('\n---\n'),
              erpId: singleHit.invoice_serial || singleHit.id.slice(0, 8),
              erpDate: singleHit.date,
              erpAmount: round2(Number(singleHit.amount) || 0),
              erpMethod: singleHit.method || '-',
              diff,
              note: `متطابق (تجميع ${activeBots.length} تحويلات واتساب: ${activeBots.map((b) => b.amount).join(' + ')} = ${botSum} ج.م)`,
            },
            `trf:grp:${activeBots.map((b) => b.id).join(',')}:${singleHit.id.slice(0, 8)}`
          )
        );
        continue;
      }

      // Case 2b: Multiple bot transfers equal sum of multiple ERP collections on same window (e.g. 18000+2000 == 17420+2580)
      const colSum = round2(nearbyCols.reduce((s, c) => s + (Number(c.amount) || 0), 0));
      if ((activeBots.length >= 2 || nearbyCols.length >= 2) && Math.abs(botSum - colSum) <= tol) {
        activeBots.forEach((b) => usedBotTrfIds.add(b.id));
        nearbyCols.forEach((c) => usedColIds.add(c.id));
        const diff = round2(botSum - colSum);
        transfersAuditRows.push(
          attachResolution(
            {
              auditStatus: 'matched',
              ymd,
              customerName: activeBots[0].cMeta.name,
              botCustomerRaw: activeBots[0].customer_name,
              erpCustomerName: nearbyCols[0].cMeta.name,
              erpCustomerId: nearbyCols[0].cMeta.erpId,
              botId: activeBots.map((b) => b.id).join(' + '),
              botDate: activeBots[0].message_date,
              botAmount: botSum,
              botChannel: Array.from(new Set(activeBots.map((b) => b.recipient || b.method))).join(' / '),
              botRawText: activeBots.map((b) => `[${b.id}: ${b.amount}]\n${b.raw_text || ''}`).join('\n---\n'),
              erpId: nearbyCols.map((c) => c.invoice_serial || c.id.slice(0, 8)).join(' + '),
              erpDate: nearbyCols[0].date,
              erpAmount: colSum,
              erpMethod: Array.from(new Set(nearbyCols.map((c) => c.method || '-'))).join(' / '),
              diff,
              note: `متطابق (تجميع ${activeBots.length} حركات بوت = ${nearbyCols.length} حركات ERP بمجموع ${botSum} ج.م)`,
            },
            `trf:m2m:${activeBots.map((b) => b.id).join(',')}`
          )
        );
      }
    }
  }

  // PASS 3: Distributor Exact Matches
  for (const bt of allBotTransfers) {
    if (usedBotTrfIds.has(bt.id)) continue;
    const botAmt = Number(bt.amount) || 0;
    const distInfo =
      findDistributorForCustomer(bt.cMeta.name, input.distributorGroups) ||
      findDistributorForCustomer(bt.customer_name, input.distributorGroups);
    if (!distInfo) continue;

    const distCols = erpCollectionsPool
      .filter(
        (col) =>
          !usedColIds.has(col.id) &&
          isDistributorCustomer(col.cMeta.name, distInfo.distributor) &&
          daysDiff(bt.ymd, col.ymd) <= 3 &&
          Math.abs((Number(col.amount) || 0) - botAmt) <= tol
      )
      .sort((a, b) => daysDiff(bt.ymd, a.ymd) - daysDiff(bt.ymd, b.ymd));

    if (distCols.length) {
      const best = distCols[0];
      usedBotTrfIds.add(bt.id);
      usedColIds.add(best.id);
      transfersAuditRows.push(buildTransferRow(bt, best, { viaDistributor: distInfo.distributor }));
    }
  }

  // PASS 4: Cross-Name Suggested Matches (Same Day ±1, Same Amount ±10, Compatible Channel!)
  const suggestedTrfPairs: Array<{ bt: (typeof allBotTransfers)[number]; col: (typeof erpCollectionsPool)[number]; dDay: number; dAmt: number }> = [];
  for (const bt of allBotTransfers) {
    if (usedBotTrfIds.has(bt.id)) continue;
    const botAmt = Number(bt.amount) || 0;
    if (botAmt < 50) continue;
    for (const col of erpCollectionsPool) {
      if (usedColIds.has(col.id)) continue;
      if (isChannelConflict(bt.bucket, col.bucket)) continue;
      const dDay = daysDiff(bt.ymd, col.ymd);
      if (dDay > 1) continue;
      const dAmt = Math.abs((Number(col.amount) || 0) - botAmt);
      if (dAmt <= tol) {
        suggestedTrfPairs.push({ bt, col, dDay, dAmt });
      }
    }
  }
  suggestedTrfPairs.sort((a, b) => (a.dDay !== b.dDay ? a.dDay - b.dDay : a.dAmt - b.dAmt));
  for (const p of suggestedTrfPairs) {
    if (usedBotTrfIds.has(p.bt.id) || usedColIds.has(p.col.id)) continue;
    usedBotTrfIds.add(p.bt.id);
    usedColIds.add(p.col.id);
    transfersAuditRows.push(buildTransferRow(p.bt, p.col, { suggested: true }));
  }

  // PASS 5: Remaining Same-Customer Mismatches (only compatible channels within ±2 days)
  const mismatchTrfPairs: Array<{ bt: (typeof allBotTransfers)[number]; col: (typeof erpCollectionsPool)[number]; dDay: number; dAmt: number }> = [];
  for (const bt of allBotTransfers) {
    if (usedBotTrfIds.has(bt.id)) continue;
    const botAmt = Number(bt.amount) || 0;
    for (const col of erpCollectionsPool) {
      if (usedColIds.has(col.id)) continue;
      if (col.cMeta.key !== bt.cMeta.key) continue;
      if (col.bucket === 'cash' && bt.bucket !== 'cash') continue;
      const dDay = daysDiff(bt.ymd, col.ymd);
      if (dDay > 2) continue;
      const dAmt = Math.abs((Number(col.amount) || 0) - botAmt);
      mismatchTrfPairs.push({ bt, col, dDay, dAmt });
    }
  }
  mismatchTrfPairs.sort((a, b) => (a.dDay !== b.dDay ? a.dDay - b.dDay : a.dAmt - b.dAmt));
  for (const p of mismatchTrfPairs) {
    if (usedBotTrfIds.has(p.bt.id) || usedColIds.has(p.col.id)) continue;
    usedBotTrfIds.add(p.bt.id);
    usedColIds.add(p.col.id);
    transfersAuditRows.push(buildTransferRow(p.bt, p.col));
  }

  // Remaining unmatched Bot transfers
  for (const bt of allBotTransfers) {
    if (usedBotTrfIds.has(bt.id)) continue;
    const botAmt = round2(Number(bt.amount) || 0);
    transfersAuditRows.push(
      attachResolution(
        {
          auditStatus: 'missing_in_erp',
          ymd: bt.ymd,
          customerName: bt.cMeta.name,
          botCustomerRaw: bt.customer_name,
          erpCustomerName: '',
          erpCustomerId: null,
          botId: bt.id,
          botDate: bt.message_date,
          botAmount: botAmt,
          botChannel: bt.recipient || bt.method,
          botSender: bt.sender_name || bt.sender || '',
          botRawText: bt.raw_text || '',
          receiptAudit: findReceiptEvidence(bt.id, bt.whatsapp_msg_id),
          erpRecordId: null,
          erpId: '-',
          erpDate: '-',
          erpAmount: null,
          erpMethod: '-',
          erpCreatedBy: '',
          diff: botAmt,
          note: 'تحويل مسجل بالبوت من الواتساب ولم يُسجل في تحصيلات الـ ERP',
        },
        `trf:${bt.id}:missing_erp`
      )
    );
  }

  // Remaining unmatched ERP collections
  for (const col of erpCollectionsPool) {
    if (col.ymd < from || col.ymd > to || usedColIds.has(col.id)) continue;
    const erpId = col.invoice_serial || col.id.slice(0, 8);
    transfersAuditRows.push(
      attachResolution(
        {
          auditStatus: 'missing_in_bot',
          ymd: col.ymd,
          customerName: col.cMeta.name,
          botCustomerRaw: '',
          erpCustomerName: col.cMeta.name,
          erpCustomerId: col.cMeta.erpId,
          botId: '-',
          botDate: '-',
          botAmount: null,
          botChannel: '-',
          botSender: '',
          botRawText: '',
          receiptAudit: null,
          erpRecordId: col.id,
          erpId,
          erpDate: col.date,
          erpAmount: round2(Number(col.amount) || 0),
          erpMethod: col.method || '-',
          erpCreatedBy: col.employee || '',
          diff: -round2(Number(col.amount) || 0),
          note:
            col.bucket === 'cash'
              ? 'تحصيل نقدي مسجل بالـ ERP (لا يُرسل عادة في جروب التحويلات)'
              : 'تحصيل إلكتروني/بنكي مسجل في الـ ERP ولم يُرصد في جروب التحويلات خلال الفترة',
        },
        `trf:missing_bot:${col.id.slice(0, 8)}`
      )
    );
  }
  transfersAuditRows.sort((a, b) => String(b.ymd || '').localeCompare(String(a.ymd || '')));

  // ============================================================================
  // 3. NEW: OUTFLOWS & WALLET OUT AUDIT (Line-by-Line vs ERP wallet_ledger OUT)
  // ============================================================================
  const botWalletOutRows = input.outflows
    .filter((o) => !/\[ملغي\]/.test(o.notes || ''))
    .map((o) => ({ ...o, ymd: toCairoYMD(o.message_ts || o.created_at) }))
    .filter((o) => o.ymd >= from && o.ymd <= to && isOfficeWalletOutflow(o));

  const erpWalletOutRows = (input.erpCache.wallet_ledger || [])
    .filter((w) => w.direction === 'out')
    .map((w) => ({ ...w, ymd: toCairoYMD(w.date) }))
    .filter((w) => w.ymd >= from && w.ymd <= toPlus1);

  const usedBotOutIds = new Set<string>();
  const usedErpOutIds = new Set<string>();
  const outflowsAuditRows: Array<Record<string, unknown>> = [];

  // Pass 1: Exact matches (daysDiff <= 2, diff <= 10)
  const exactOutPairs: Array<{ bo: (typeof botWalletOutRows)[number]; ew: (typeof erpWalletOutRows)[number]; dDay: number; dAmt: number }> = [];
  for (const bo of botWalletOutRows) {
    const bAmt = Number(bo.amount) || 0;
    for (const ew of erpWalletOutRows) {
      const dDay = daysDiff(bo.ymd, ew.ymd);
      if (dDay > 2) continue;
      const dAmt = Math.abs((Number(ew.amount) || 0) - bAmt);
      if (dAmt <= tol) {
        exactOutPairs.push({ bo, ew, dDay, dAmt });
      }
    }
  }
  exactOutPairs.sort((a, b) => (a.dDay !== b.dDay ? a.dDay - b.dDay : a.dAmt - b.dAmt));
  for (const p of exactOutPairs) {
    if (usedBotOutIds.has(p.bo.id) || usedErpOutIds.has(p.ew.id)) continue;
    usedBotOutIds.add(p.bo.id);
    usedErpOutIds.add(p.ew.id);
    const diff = round2((Number(p.bo.amount) || 0) - (Number(p.ew.amount) || 0));
    outflowsAuditRows.push(
      attachResolution(
        {
          auditStatus: 'matched',
          ymd: p.bo.ymd,
          customerName: p.bo.beneficiary || p.ew.counterparty || p.bo.type,
          botId: p.bo.id,
          botDate: p.bo.date,
          botAmount: round2(Number(p.bo.amount) || 0),
          botChannel: p.bo.channel,
          botSender: p.bo.sender || '',
          botRawText: p.bo.notes || '',
          receiptAudit: findReceiptEvidence(p.bo.id, p.bo.whatsapp_msg_id),
          erpRecordId: p.ew.id,
          erpId: p.ew.id.slice(0, 8),
          erpDate: p.ew.date,
          erpAmount: round2(Number(p.ew.amount) || 0),
          erpCategory: p.ew.category || p.ew.notes || '-',
          diff,
          note: diff === 0 ? 'متطابق مع سجل محفظة الـ ERP' : `متطابق (فرق بسيط ${diff} ج.م)`,
        },
        `out:${p.bo.id}:${p.ew.id.slice(0, 8)}`
      )
    );
  }

  // Pass 2: Same-day grouped outflows (e.g. multiple tips or split factory transfers)
  const remBotOutByDay = new Map<string, Array<(typeof botWalletOutRows)[number]>>();
  for (const bo of botWalletOutRows) {
    if (usedBotOutIds.has(bo.id)) continue;
    const arr = remBotOutByDay.get(bo.ymd) || [];
    arr.push(bo);
    remBotOutByDay.set(bo.ymd, arr);
  }
  for (const [ymd, dayOuts] of remBotOutByDay.entries()) {
    const nearbyErp = erpWalletOutRows.filter((e) => !usedErpOutIds.has(e.id) && daysDiff(ymd, e.ymd) <= 1);
    if (!nearbyErp.length) continue;
    const bSum = round2(dayOuts.reduce((s, o) => s + (Number(o.amount) || 0), 0));
    const singleErp = nearbyErp.find((e) => Math.abs((Number(e.amount) || 0) - bSum) <= tol);
    if (singleErp && dayOuts.length >= 2) {
      dayOuts.forEach((o) => usedBotOutIds.add(o.id));
      usedErpOutIds.add(singleErp.id);
      outflowsAuditRows.push(
        attachResolution(
          {
            auditStatus: 'matched',
            ymd,
            customerName: dayOuts[0].beneficiary || singleErp.counterparty || 'منصرف محفظة',
            botId: dayOuts.map((o) => o.id).join(' + '),
            botDate: dayOuts[0].date,
            botAmount: bSum,
            botChannel: dayOuts[0].channel,
            botSender: dayOuts[0].sender || '',
            botRawText: dayOuts.map((o) => `[${o.id}: ${o.amount}] ${o.notes}`).join('\n'),
            receiptAudit: findReceiptEvidence(dayOuts[0].id, dayOuts[0].whatsapp_msg_id),
            erpRecordId: singleErp.id,
            erpId: singleErp.id.slice(0, 8),
            erpDate: singleErp.date,
            erpAmount: round2(Number(singleErp.amount) || 0),
            erpCategory: singleErp.category || singleErp.notes || '-',
            diff: round2(bSum - (Number(singleErp.amount) || 0)),
            note: `متطابق (تجميع ${dayOuts.length} حركات منصرف بوت = حركة واحدة بالـ ERP)`,
          },
          `out:grp:${dayOuts.map((o) => o.id).join(',')}`
        )
      );
    }
  }

  // Unmatched Bot outflows (e.g. duplicate summary or forgot to enter in ERP!)
  for (const bo of botWalletOutRows) {
    if (usedBotOutIds.has(bo.id)) continue;
    const amt = round2(Number(bo.amount) || 0);
    outflowsAuditRows.push(
      attachResolution(
        {
          auditStatus: 'missing_in_erp',
          ymd: bo.ymd,
          customerName: bo.beneficiary || bo.type,
          botId: bo.id,
          botDate: bo.date,
          botAmount: amt,
          botChannel: bo.channel,
          botSender: bo.sender || '',
          botRawText: bo.notes || '',
          receiptAudit: findReceiptEvidence(bo.id, bo.whatsapp_msg_id),
          erpRecordId: null,
          erpId: '-',
          erpDate: '-',
          erpAmount: null,
          erpCategory: '-',
          diff: amt,
          note: 'منصرف من محفظة المكتب مسجل بالبوت ولم يُسجل في wallet_ledger بالـ ERP (تحقق من عدم التكرار أو النسيان)',
        },
        `out:${bo.id}:missing_erp`
      )
    );
  }

  // Unmatched ERP wallet outflows (entered in ERP without WhatsApp notice!)
  for (const ew of erpWalletOutRows) {
    if (ew.ymd < from || ew.ymd > to || usedErpOutIds.has(ew.id)) continue;
    const amt = round2(Number(ew.amount) || 0);
    outflowsAuditRows.push(
      attachResolution(
        {
          auditStatus: 'missing_in_bot',
          ymd: ew.ymd,
          customerName: ew.counterparty || ew.category || 'منصرف محفظة ERP',
          botId: '-',
          botDate: '-',
          botAmount: null,
          botChannel: '-',
          botSender: '',
          botRawText: '',
          receiptAudit: null,
          erpRecordId: ew.id,
          erpId: ew.id.slice(0, 8),
          erpDate: ew.date,
          erpAmount: amt,
          erpCategory: ew.notes || ew.category || '-',
          diff: -amt,
          note: 'منصرف مسجل في محفظة الـ ERP ولم يُرصد في جروب المنصرف بالبوت',
        },
        `out:missing_bot:${ew.id.slice(0, 8)}`
      )
    );
  }
  outflowsAuditRows.sort((a, b) => String(b.ymd || '').localeCompare(String(a.ymd || '')));

  // ============================================================================
  // 4. WALLET & APPLES-TO-APPLES FACTORY SUMMARY
  // ============================================================================
  const walletStartYMD = input.openingDateYMD || '2026-11-01';
  let botOfficeIn = 0;
  let botDirectBankFactory = 0;
  for (const t of input.transfers) {
    if (t.status === 'ملغي') continue;
    const ymd = toCairoYMD(t.message_ts || t.created_at);
    if (ymd && ymd >= walletStartYMD && isOfficeWalletTransfer(t)) {
      botOfficeIn += Number(t.amount) || 0;
    }
    if (ymd && ymd >= from && ymd <= to && classifyBotTransferBucket(t) === 'factory_bank') {
      botDirectBankFactory += Number(t.amount) || 0;
    }
  }

  let botOfficeOut = 0;
  let botFactoryWalletOut = 0;
  for (const o of input.outflows) {
    if (/\[ملغي\]/.test(o.notes || '')) continue;
    const amt = Number(o.amount) || 0;
    const ymd = toCairoYMD(o.message_ts || o.created_at);
    const tp = (o.type || '').toLowerCase();
    if (ymd && ymd >= from && ymd <= to && (tp.includes('مصنع') || (o.beneficiary || '').includes('مصنع'))) {
      botFactoryWalletOut += amt;
    }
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

  const erpFpInRange = (input.erpCache.factory_payments || []).filter((f) => {
    const ymd = toCairoYMD(f.date);
    return ymd >= from && ymd <= to;
  });
  const erpFactoryWallet = round2(
    erpFpInRange.filter((f) => f.method === 'wallet_factory').reduce((s, f) => s + (Number(f.amount) || 0), 0)
  );
  const erpFactoryBank = round2(
    erpFpInRange.filter((f) => f.method === 'bank_factory').reduce((s, f) => s + (Number(f.amount) || 0), 0)
  );
  const erpFactoryCash = round2(
    erpFpInRange.filter((f) => f.method === 'cash_factory').reduce((s, f) => s + (Number(f.amount) || 0), 0)
  );
  const erpFactoryTotal = round2(erpFactoryWallet + erpFactoryBank + erpFactoryCash);

  const countBy = (arr: Array<Record<string, unknown>>) =>
    arr.reduce<Record<string, number>>((acc, x) => {
      const k = String(x.auditStatus || 'unknown');
      acc[k] = (acc[k] || 0) + 1;
      if (x.isDismissed) {
        acc.dismissed = (acc.dismissed || 0) + 1;
      }
      if (k !== 'matched' && !x.isResolved && !x.isDismissed) {
        acc.unresolvedIssues = (acc.unresolvedIssues || 0) + 1;
      }
      return acc;
    }, {});

  const distributorSuggestions = discoverDistributorSuggestions({
    suggestedRows: [
      ...ordersAuditRows.filter((r) => r.auditStatus === 'suggested_match' && !r.isResolved && !r.isDismissed),
      ...transfersAuditRows.filter((r) => r.auditStatus === 'suggested_match' && !r.isResolved && !r.isDismissed),
    ],
    distributorGroups: input.distributorGroups || [],
    erpCustomers,
    erpInvoices: input.erpCache.recent_invoices || [],
  });

  const ordersCounts = countBy(ordersAuditRows);
  const transfersCounts = {
    ...countBy(transfersAuditRows),
    excludedCashCount,
    excludedCashTotal,
    excludedBotCashCount,
    excludedBotCashTotal,
    excludedInternalCount,
  } as Record<string, number>;
  const outflowsCounts = countBy(outflowsAuditRows);
  const arbitrationLog = input.arbitrationLog || [];
  const totalDismissedInRange =
    (ordersCounts.dismissed || 0) + (transfersCounts.dismissed || 0) + (outflowsCounts.dismissed || 0);
  const arbitrationScorecard = {
    ...computeArbitrationScorecard(arbitrationLog, {
      orders: ordersCounts,
      transfers: transfersCounts,
      outflows: outflowsCounts,
    }),
    dismissedCount: totalDismissedInRange,
  };

  return {
    range: { from, to },
    includeCashCollections: includeCash,
    erpLastSyncAt: input.erpCache.last_sync_at,
    summary: {
      orders: ordersCounts,
      transfers: transfersCounts,
      outflows: outflowsCounts,
      wallet: {
        openingBalance: round2(input.openingBalance),
        botOfficeIn: round2(botOfficeIn),
        botOfficeOut: round2(botOfficeOut),
        botWalletBalance,
        erpWalletIn,
        erpWalletOut,
        erpLatestWalletBal,
        walletVariance,
        botFactoryTotal: round2(botFactoryWalletOut),
        erpFactoryTotal,
        erpFactoryWallet,
        botDirectBankFactory: round2(botDirectBankFactory),
        erpFactoryBank,
        erpFactoryCash,
      },
    },
    ordersAudit: ordersAuditRows,
    transfersAudit: transfersAuditRows,
    outflowsAudit: outflowsAuditRows,
    distributorSuggestions,
    distributorGroups: input.distributorGroups || [],
    aliases,
    aliasesCount: Object.keys(aliases).length,
    resolutionsCount: Object.keys(resolutions).length,
    dismissedCount: Object.keys(dismissed).length,
    arbitrationScorecard,
    arbitrationLog: arbitrationLog.slice(0, 100),
    smartRules: rules,
  };
}

export async function runCrossAudit(fromYMD = '2026-11-01', toYMD = '', includeCashCollections = false) {
  const [
    orders,
    transfers,
    outflows,
    erpCache,
    settings,
    aliases,
    resolutions,
    dismissed,
    receiptAudits,
    arbitrationLog,
    smartRules,
  ] = await Promise.all([
    db.getOrders(),
    db.getTransfers(),
    db.getOutflows(),
    loadErpCache(),
    getSettings(),
    db.getAuditAliases(),
    db.getAuditResolutions(),
    db.getAuditDismissed().catch(() => ({})),
    db.getReceiptAudits(500).catch(() => []),
    db.getArbitrationLog().catch(() => []),
    db.getSmartAuditRules().catch(() => DEFAULT_AUDIT_SMART_RULES),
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
    aliases,
    resolutions,
    dismissed,
    includeCashCollections,
    receiptAudits,
    arbitrationLog,
    smartRules,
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

export async function applyErpAmountToBotOrder(botOrderId: string, erpAmount: number, erpStatus?: string) {
  const amt = round2(Number(erpAmount) || 0);
  if (!botOrderId || amt <= 0) throw new Error('معرف الطلب أو مبلغ الـ ERP غير صالح');
  const patch: Partial<BotOrder> = {
    collection_amount: amt,
    is_complete: true,
    needs_review: false,
    is_edited: true,
  };
  if (erpStatus === 'قيد التشغيل' || erpStatus === 'تم التسليم') {
    patch.status = erpStatus;
  }
  const updated = await db.updateOrder(botOrderId, patch);
  if (!updated) throw new Error('لم يتم العثور على الطلبية في البوت');
  return { success: true, order: updated };
}
