import { normalizeArabicName } from '../parsers/normalize';
import { DistributorGroup, ErpCustomer, ErpInvoice } from '../types/models';

const TITLE_PREFIX_RE =
  /^(?:ا|أ|إ|م|أستاذ|استاذ|المهندس|مهندس|الحاج|حاج|معرض|محل|شركة|شركه|الاستاذ|الأستاذ|د)\s*[/\\.\-:]?\s*/gi;

const GENERIC_SINGLE_WORDS = new Set([
  'محمد',
  'احمد',
  'محمود',
  'علي',
  'حسن',
  'حسين',
  'خالد',
  'طارق',
  'ياسر',
  'علاء',
  'سيد',
  'ابراهيم',
  'مصطفي',
  'عمرو',
  'عمر',
  'ايمن',
  'هاني',
  'وليد',
  'شريف',
  'سمير',
  'تامر',
  'كريم',
  'عبد',
  'ابو',
  'يوسف',
  'عادل',
  'رضا',
  'حسام',
]);

/**
 * Strips titles/prefixes and normalizes Arabic characters for safe person comparison.
 */
export function normalizePersonName(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/(?:لاغي|ملغي|ملغى|لاغى)/gi, ' ')
    .replace(TITLE_PREFIX_RE, '')
    .replace(/[^\u0600-\u06FFa-zA-Z0-9\s]/g, ' ');
  return normalizeArabicName(cleaned);
}

function tokenize(norm: string): string[] {
  return norm
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

/**
 * Safe sub-customer matcher (ZERO false positives on single generic first names!).
 * - Exact match on normalized person name always matches (e.g. "م/ محمود" === "محمود").
 * - Substring match is ONLY allowed when the shorter side has >= 2 tokens
 *   (so "محمود" NEVER falsely matches "محمود صبري" or "محمود رضا"!).
 */
export function matchesSubCustomerName(rawCandidate: string, subCustomerEntry: string): boolean {
  const candNorm = normalizePersonName(rawCandidate);
  const subNorm = normalizePersonName(subCustomerEntry);
  if (!candNorm || !subNorm) return false;
  if (candNorm === subNorm) return true;

  const candTokens = tokenize(candNorm);
  const subTokens = tokenize(subNorm);

  // If sub-customer is a single word (e.g. "محمود"), require exact normalized match only!
  if (subTokens.length < 2) return false;
  // If candidate is a single generic word (e.g. "محمود"), NEVER match a multi-word sub-customer like "محمود صبري"!
  if (candTokens.length < 2 && GENERIC_SINGLE_WORDS.has(candNorm)) return false;

  if (candNorm.includes(subNorm)) return true;
  if (candTokens.length >= 2 && subNorm.includes(candNorm)) return true;

  return false;
}

export function isDistributorCustomer(rawName: string, distributorName: string): boolean {
  const candNorm = normalizePersonName(rawName);
  const distNorm = normalizePersonName(distributorName);
  if (!candNorm || !distNorm) return false;
  if (candNorm === distNorm) return true;
  const distTokens = tokenize(distNorm);
  if (distTokens.length < 2) {
    // Single-word distributor like "حلمي" must NOT match "مصطفى حلمي" or "بسيوني حلمي"!
    return false;
  }
  return candNorm.includes(distNorm) || (tokenize(candNorm).length >= 2 && distNorm.includes(candNorm));
}

export function findDistributorForCustomer(
  rawName: string,
  distributorGroups: DistributorGroup[]
): { distributor: string; distNorm: string; matchedSubCustomer: string } | null {
  const candNorm = normalizePersonName(rawName);
  if (!candNorm) return null;

  for (const grp of distributorGroups || []) {
    if (isDistributorCustomer(rawName, grp.distributor)) continue;
    for (const sc of grp.subCustomers || []) {
      if (matchesSubCustomerName(rawName, sc)) {
        return {
          distributor: grp.distributor,
          distNorm: normalizePersonName(grp.distributor),
          matchedSubCustomer: sc,
        };
      }
    }
  }
  return null;
}

/**
 * Checks whether two names look like spelling variants of the SAME person
 * (e.g. "محمد البقري" vs "محمود البقري") vs two genuinely different people
 * (e.g. "م/ احمد عبدالعزيز" vs "حلمي").
 */
function areNamesLikelySamePerson(nameA: string, nameB: string): boolean {
  const a = normalizePersonName(nameA);
  const b = normalizePersonName(nameB);
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;

  const tA = new Set(tokenize(a));
  const tB = new Set(tokenize(b));
  let overlap = 0;
  let distinctOverlap = false;
  for (const t of tA) {
    if (tB.has(t)) {
      overlap++;
      if (!GENERIC_SINGLE_WORDS.has(t) && t.length >= 3) distinctOverlap = true;
    }
  }
  if (distinctOverlap) return true;
  return overlap >= 2;
}

export interface DiscoveredDistributorSuggestion {
  kind: 'new_sub_customer' | 'new_distributor';
  erpCustomerId: string | null;
  erpCustomerName: string;
  suggestedSubCustomers: Array<{
    botName: string;
    hitsCount: number;
    sampleAmount: number;
    sampleDate: string;
    hasOwnErpAccount: boolean;
  }>;
  totalHits: number;
  confidence: 'high' | 'medium';
  reason: string;
}

/**
 * Automatic Future Distributor Discovery Engine:
 * Inspects cross-name amount+date matches from Audit Radar and detects:
 * 1) New sub-customers ordering/paying under an ALREADY-KNOWN distributor.
 * 2) Brand-new ERP customers who repeatedly receive orders/payments sent under
 *    >= 2 genuinely distinct WhatsApp customer names (not spelling variants!).
 */
export function discoverDistributorSuggestions(params: {
  suggestedRows: Array<Record<string, unknown>>;
  distributorGroups: DistributorGroup[];
  erpCustomers: ErpCustomer[];
  erpInvoices: ErpInvoice[];
}): DiscoveredDistributorSuggestion[] {
  const { suggestedRows, distributorGroups, erpCustomers, erpInvoices } = params;
  if (!suggestedRows.length) return [];

  // Build quick lookup of ERP customer names that actively have their OWN ERP invoices
  const activeErpInvoiceNames = new Set<string>();
  for (const inv of erpInvoices || []) {
    if (inv.status === 'cancelled') continue;
    const n = normalizePersonName(inv.customer_name || '');
    if (n) activeErpInvoiceNames.add(n);
  }
  const activeErpCustNames = new Set<string>(
    (erpCustomers || []).map((c) => normalizePersonName(c.name || '')).filter(Boolean)
  );

  // Group suggested_match rows by ERP customer
  const byErp = new Map<
    string,
    {
      erpCustomerId: string | null;
      erpCustomerName: string;
      subs: Map<string, { botName: string; hitsCount: number; sampleAmount: number; sampleDate: string; hasOwnErpAccount: boolean }>;
      totalHits: number;
    }
  >();

  for (const row of suggestedRows) {
    if (row.isResolved) continue;
    const erpName = String(row.erpCustomerName || '').trim();
    const botName = String(row.botCustomerRaw || '').trim();
    if (!erpName || !botName) continue;
    if (areNamesLikelySamePerson(erpName, botName)) continue; // Spelling variant -> Alias, NOT distributor!

    const erpKey = normalizePersonName(erpName);
    if (!erpKey) continue;

    // Skip if already mapped under this distributor
    const existingGroup = (distributorGroups || []).find((g) => isDistributorCustomer(erpName, g.distributor));
    if (existingGroup && existingGroup.subCustomers.some((sc) => matchesSubCustomerName(botName, sc))) {
      continue;
    }

    if (!byErp.has(erpKey)) {
      byErp.set(erpKey, {
        erpCustomerId: row.erpCustomerId ? String(row.erpCustomerId) : null,
        erpCustomerName: erpName,
        subs: new Map(),
        totalHits: 0,
      });
    }
    const bucket = byErp.get(erpKey)!;
    bucket.totalHits++;

    const botKey = normalizePersonName(botName);
    const hasOwnErpAccount = activeErpInvoiceNames.has(botKey) || activeErpCustNames.has(botKey);
    const prev = bucket.subs.get(botKey);
    if (prev) {
      prev.hitsCount++;
    } else {
      bucket.subs.set(botKey, {
        botName,
        hitsCount: 1,
        sampleAmount: Number(row.botAmount || row.erpAmount || 0),
        sampleDate: String(row.ymd || ''),
        hasOwnErpAccount,
      });
    }
  }

  const results: DiscoveredDistributorSuggestion[] = [];

  for (const entry of byErp.values()) {
    const knownGroup = (distributorGroups || []).find((g) => isDistributorCustomer(entry.erpCustomerName, g.distributor));
    const allSubs = Array.from(entry.subs.values()).sort(
      (a, b) => Number(a.hasOwnErpAccount) - Number(b.hasOwnErpAccount) || b.hitsCount - a.hitsCount
    );
    // Prioritize sub-customers who do NOT have their own active ERP invoices (strongest distributor signal!)
    const nonErpSubs = allSubs.filter((s) => !s.hasOwnErpAccount);

    if (knownGroup) {
      const candidateSubs = nonErpSubs.length > 0 ? nonErpSubs : allSubs;
      if (candidateSubs.length > 0) {
        results.push({
          kind: 'new_sub_customer',
          erpCustomerId: entry.erpCustomerId,
          erpCustomerName: knownGroup.distributor,
          suggestedSubCustomers: candidateSubs.slice(0, 6),
          totalHits: entry.totalHits,
          confidence: nonErpSubs.length > 0 ? 'high' : 'medium',
          reason: `عملاء فرعيون جدد تطابقت مبالغهم وتواريخهم مع الموزع المسجل "${knownGroup.distributor}"`,
        });
      }
    } else if (nonErpSubs.length >= 2 || (allSubs.length >= 3 && entry.totalHits >= 3)) {
      const chosen = nonErpSubs.length >= 2 ? nonErpSubs : allSubs;
      results.push({
        kind: 'new_distributor',
        erpCustomerId: entry.erpCustomerId,
        erpCustomerName: entry.erpCustomerName,
        suggestedSubCustomers: chosen.slice(0, 6),
        totalHits: entry.totalHits,
        confidence: nonErpSubs.length >= 2 ? 'high' : 'medium',
        reason: `تطابقت فواتير/تحصيلات "${entry.erpCustomerName}" مع ${chosen.length} أسماء عملاء مختلفين على الواتساب — يرجّح أنه موزع جديد`,
      });
    }
  }

  return results.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'new_sub_customer' ? -1 : 1;
    if (a.confidence !== b.confidence) return a.confidence === 'high' ? -1 : 1;
    return b.totalHits - a.totalHits;
  });
}

/**
 * Pure helper to upsert a distributor and merge sub-customers without duplicates.
 */
export function mergeDistributorSubCustomers(
  groups: DistributorGroup[],
  distributorName: string,
  newSubs: string[]
): DistributorGroup[] {
  const cleanDist = distributorName.trim();
  if (!cleanDist) return groups;
  const cleanSubs = newSubs.map((s) => s.trim()).filter(Boolean);

  const next = (groups || []).map((g) => ({
    distributor: g.distributor,
    subCustomers: [...(g.subCustomers || [])],
  }));

  const existing = next.find((g) => isDistributorCustomer(g.distributor, cleanDist));
  if (existing) {
    for (const s of cleanSubs) {
      const already = existing.subCustomers.some((x) => normalizePersonName(x) === normalizePersonName(s));
      if (!already) existing.subCustomers.push(s);
    }
  } else {
    const deduped: string[] = [];
    for (const s of cleanSubs) {
      if (!deduped.some((x) => normalizePersonName(x) === normalizePersonName(s))) {
        deduped.push(s);
      }
    }
    next.push({ distributor: cleanDist, subCustomers: deduped });
  }
  return next;
}
