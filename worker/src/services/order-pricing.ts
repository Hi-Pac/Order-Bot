import crypto from 'node:crypto';
import { isBotSupabaseConfigured } from '../config/env';
import { logger } from '../lib/logger';
import { getBotSupabase } from '../lib/supabase';
import { normalizeAlef, normalizeArabicDigits, normalizeArabicName, round2 } from '../parsers/normalize';
import { extractCashDepositFromText, parsePart1 } from '../parsers/order-parser';
import {
  BotOrder,
  BotTransfer,
  CustomerAliasEntry,
  DistributorGroup,
  ErpCollection,
  ErpCustomer,
  ErpInvoice,
  ErpSyncCache,
  OrderItem,
} from '../types/models';
import { findDistributorForCustomer, isDistributorCustomer } from './distributors';

export type PricingRuleType =
  | 'customer_discount'
  | 'distributor_link'
  | 'shipping_or_addon'
  | 'product_alias'
  | 'general_note';

export interface LearnedPricingRule {
  id: string;
  type: PricingRuleType;
  customerName?: string;
  distributorName?: string;
  discountPct?: number;
  productKeyword?: string;
  minQty?: number;
  deltaAmount?: number;
  erpProductName?: string;
  unitPrice?: number;
  summaryAr: string;
  rawOwnerReason: string;
  createdAt: string;
  createdBy: string;
  sourceApprovalId?: string;
}

export interface PricedOrderLine {
  raw: string;
  quantity: number;
  weight: string;
  unitType: string;
  matchedProductId: string | null;
  matchedProductName: string | null;
  unitPrice: number;
  lineTotal: number;
  mapped: boolean;
}

export type PricingAuditStatus =
  | 'ok'
  | 'ok_historical_discount'
  | 'ok_bulk_tier'
  | 'ok_after_deposit'
  | 'ok_prepaid'
  | 'ok_old_balance'
  | 'ok_shipping_addon'
  | 'ok_learned_rule'
  | 'ok_exempt'
  | 'prepaid_unverified'
  | 'unverifiable'
  | 'mismatch';

export interface PricingAuditResult {
  orderId: string;
  customerRaw: string;
  resolvedErpCustomer: string | null;
  resolvedDistributor: string | null;
  lines: PricedOrderLine[];
  allItemsMapped: boolean;
  unmappedItems: string[];
  grossTotal: number;
  profileDiscountPct: number | null;
  appliedDiscountPct: number;
  candidateDiscountPcts: number[];
  expectedNetBeforeDeposit: number;
  matchedDepositAmount: number;
  matchedDepositIds: string[];
  expectedCollection: number;
  actualCollection: number;
  diff: number;
  diffPct: number;
  status: PricingAuditStatus;
  shouldAlertOwner: boolean;
  matchedRuleSummary?: string;
  explanationAr: string;
}

const KEY_PRICING_RULES = '__pricing_learned_rules__';
let rulesCache: { items: LearnedPricingRule[]; loadedAt: number } | null = null;

export function invalidatePricingRulesCache(): void {
  rulesCache = null;
}

export async function getLearnedPricingRules(): Promise<LearnedPricingRule[]> {
  if (rulesCache && Date.now() - rulesCache.loadedAt < 30_000) {
    return rulesCache.items;
  }
  if (!isBotSupabaseConfigured()) return [];
  try {
    const { data } = await getBotSupabase()
      .from('bot_monthly_openings')
      .select('balances')
      .eq('period_ym', KEY_PRICING_RULES)
      .maybeSingle();
    const items = Array.isArray((data?.balances as { items?: LearnedPricingRule[] } | null)?.items)
      ? ((data?.balances as { items: LearnedPricingRule[] }).items)
      : [];
    rulesCache = { items, loadedAt: Date.now() };
    return items;
  } catch (err) {
    logger.warn({ err }, 'Failed reading learned pricing rules');
    return [];
  }
}

export async function addLearnedPricingRule(
  rule: Omit<LearnedPricingRule, 'id' | 'createdAt'>
): Promise<LearnedPricingRule> {
  const existing = await getLearnedPricingRules();
  const created: LearnedPricingRule = {
    ...rule,
    id: `PR-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    createdAt: new Date().toISOString(),
  };
  const next = [created, ...existing].slice(0, 250);
  if (isBotSupabaseConfigured()) {
    await getBotSupabase()
      .from('bot_monthly_openings')
      .upsert(
        {
          period_ym: KEY_PRICING_RULES,
          locked_at: new Date().toISOString(),
          balances: { items: next },
        },
        { onConflict: 'period_ym' }
      );
  }
  rulesCache = { items: next, loadedAt: Date.now() };
  return created;
}

export async function deleteLearnedPricingRule(id: string): Promise<boolean> {
  const existing = await getLearnedPricingRules();
  const next = existing.filter((r) => r.id !== id);
  if (next.length === existing.length) return false;
  if (isBotSupabaseConfigured()) {
    await getBotSupabase()
      .from('bot_monthly_openings')
      .upsert(
        {
          period_ym: KEY_PRICING_RULES,
          locked_at: new Date().toISOString(),
          balances: { items: next },
        },
        { onConflict: 'period_ym' }
      );
  }
  rulesCache = { items: next, loadedAt: Date.now() };
  return true;
}

interface CatalogProduct {
  id: string;
  name: string;
  normName: string;
  unit: string;
  weight: string;
  agentPrice: number;
}

function buildCatalogIndex(rawProducts: Record<string, unknown>[]): CatalogProduct[] {
  return (rawProducts || [])
    .map((p) => ({
      id: String(p.id || ''),
      name: String(p.name || ''),
      normName: normalizeAlef(normalizeArabicDigits(String(p.name || ''))).toLowerCase(),
      unit: normalizeAlef(String(p.unit || '')).toLowerCase(),
      weight: normalizeAlef(normalizeArabicDigits(String(p.weight || ''))).toLowerCase(),
      agentPrice: Number(p.agent_price ?? p.price ?? 0) || 0,
    }))
    .filter((p) => p.name && p.agentPrice > 0);
}

function normalizeCatalogKey(s: string): string {
  return normalizeAlef(normalizeArabicDigits(s || ''))
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function findCatalogByPredicate(
  catalog: CatalogProduct[],
  pred: (p: CatalogProduct) => boolean
): CatalogProduct | null {
  const matches = catalog.filter(pred);
  if (!matches.length) return null;
  if (matches.length === 1) return matches[0];
  // NEVER rely on random UUID order! Prefer shortest/most canonical product name.
  matches.sort((a, b) => a.normName.length - b.normName.length);
  return matches[0];
}

function findExactOrShortest(
  catalog: CatalogProduct[],
  exactNames: string[],
  fallbackPred?: (p: CatalogProduct) => boolean
): CatalogProduct | null {
  const normalizedTargets = exactNames.map(normalizeCatalogKey);
  for (const target of normalizedTargets) {
    const exact = catalog.find((p) => normalizeCatalogKey(p.name) === target);
    if (exact) return exact;
  }
  return fallbackPred ? findCatalogByPredicate(catalog, fallbackPred) : null;
}

function isPlainBaseGraffito(p: CatalogProduct): boolean {
  const n = p.normName;
  return (
    n.includes('جرافيتو') &&
    !n.includes('اسمنت') &&
    !/\bh\s*0*\d/i.test(n) &&
    !n.includes('ابيض') &&
    !n.includes('ناصع') &&
    !n.includes('3535') &&
    !n.includes('1026') &&
    !n.includes('3382') &&
    !n.includes('كينورا') &&
    !n.includes('سوبر') &&
    !n.includes('اكريليك') &&
    !n.includes('مصلب') &&
    !n.includes('حصوه')
  );
}

function parseWeightKg(weightStr: string): number | null {
  const m = normalizeArabicDigits(weightStr || '').match(/(\d+(?:\.\d+)?)\s*ك/);
  return m ? parseFloat(m[1]) : null;
}

function inferUnitType(item: OrderItem, fallbackWeight = ''): string {
  if (item.unitType) return item.unitType;
  const desc = normalizeAlef(normalizeArabicDigits(item.description || item.raw || '')).toLowerCase();
  if (/^(?:ش(?:\s|$)|شي?كار)/.test(desc) || desc.includes('شكار') || desc.includes('شيكار')) return 'bag';
  if (/^(?:ب(?:\s|$)|بستل|جردل)/.test(desc) || desc.includes('بستل') || desc.includes('جردل')) return 'bucket';
  if (/^(?:ج(?:\s|$)|جالون)/.test(desc) || desc.includes('جالون')) return 'gallon';
  if (desc.includes('جامبو')) return 'jumbo';
  if (desc.includes('كرتون')) return 'carton';
  if (desc.includes('بروه') || desc.includes('بروة')) return 'piece';
  if (desc.includes('كيلو') || desc.includes('كجم')) return 'kg';
  // Domain weight rule: 2–4 kg = gallon (ج), 9–25 kg = bucket (ب) when non-bag
  const kg = parseWeightKg(item.weight || fallbackWeight);
  if (kg !== null && kg >= 2 && kg <= 4) return 'gallon';
  if (kg !== null && kg >= 9 && kg <= 25 && !desc.includes('كود')) return 'bucket';
  return 'bag';
}

function isNonCementGraffito(p: CatalogProduct): boolean {
  return !p.normName.includes('اسمنت') && !/\bh0*\d/i.test(p.normName);
}

function isGallonCatalogProduct(p: CatalogProduct): boolean {
  if (p.unit.includes('جالون') || p.normName.includes('جالون')) return true;
  if (p.unit.includes('بستل') || p.normName.includes('بستل') || p.normName.includes('شيكار')) return false;
  const kg = parseWeightKg(p.weight);
  return kg !== null && kg >= 2 && kg <= 4;
}

function isBucketCatalogProduct(p: CatalogProduct): boolean {
  if (p.unit.includes('بستل') || p.normName.includes('بستل') || p.normName.includes('جامبو')) return true;
  if (p.unit.includes('جالون') || p.normName.includes('جالون') || p.unit.includes('شيكار') || p.normName.includes('شيكار')) return false;
  const kg = parseWeightKg(p.weight);
  return kg !== null && kg >= 9 && kg <= 25;
}

function isBagCatalogProduct(p: CatalogProduct): boolean {
  return p.unit.includes('شيكار') || p.unit.includes('شكار') || p.normName.includes('شيكار') || p.normName.includes('شكار');
}

function matchesExpectedUnit(p: CatalogProduct, unit: string): boolean {
  if (unit === 'gallon') return isGallonCatalogProduct(p);
  if (unit === 'bucket' || unit === 'jumbo') return isBucketCatalogProduct(p);
  if (unit === 'bag') return isBagCatalogProduct(p);
  if (unit === 'carton') return p.normName.includes('كرتون');
  return true;
}

export function resolveItemToErpProduct(
  item: OrderItem,
  orderWeight: string,
  fullPart1: string,
  catalog: CatalogProduct[],
  learnedRules: LearnedPricingRule[]
): CatalogProduct | null {
  const normRaw = normalizeAlef(normalizeArabicDigits(`${item.description || ''} ${item.raw || ''}`)).toLowerCase();
  const normPart1 = normalizeAlef(normalizeArabicDigits(fullPart1 || '')).toLowerCase();
  const itemWeight = normalizeAlef(normalizeArabicDigits(item.weight || orderWeight || '')).toLowerCase();
  const unit = inferUnitType(item, itemWeight);
  const weightKg = parseWeightKg(itemWeight);
  const effectiveUnit =
    unit === 'gallon' || (unit !== 'bag' && weightKg !== null && weightKg >= 2 && weightKg <= 4)
      ? 'gallon'
      : unit === 'bucket' || unit === 'jumbo'
        ? unit
        : unit;

  // 0. Owner-taught product alias rules take top priority
  for (const r of learnedRules) {
    if (r.type !== 'product_alias' || !r.productKeyword) continue;
    const kw = normalizeAlef(normalizeArabicDigits(r.productKeyword)).toLowerCase();
    if (kw && normRaw.includes(kw)) {
      if (r.erpProductName) {
        const targetNorm = normalizeAlef(r.erpProductName).toLowerCase();
        const found = catalog.find((p) => p.normName.includes(targetNorm) || targetNorm.includes(p.normName));
        if (found) return found;
      }
      if (r.unitPrice && r.unitPrice > 0) {
        return {
          id: r.id,
          name: r.erpProductName || r.productKeyword,
          normName: kw,
          unit,
          weight: itemWeight,
          agentPrice: r.unitPrice,
        };
      }
    }
  }

  // 1. Cement Graffito H00xx exact code match
  const hCode = normRaw.match(/\b(h\s*0*\d{2,4})\b/i)?.[1]?.replace(/\s+/g, '').toLowerCase();
  if (hCode) {
    const exactH = findCatalogByPredicate(catalog, (p) => p.normName.replace(/\s+/g, '').includes(hCode));
    if (exactH) return exactH;
  }

  // 2. Special Graffito Codes: 1026 (380), 3535 ناصع (420), 3382 (350), كينورا — NEVER leak into regular G-codes!
  if (normRaw.includes('1026')) {
    const g1026 = findExactOrShortest(
      catalog,
      ['شيكارة جرافيتو ابيض ( 1026 )'],
      (p) => p.normName.includes('1026') && isNonCementGraffito(p)
    );
    if (g1026) return g1026;
  }
  if (normRaw.includes('3535') || (normRaw.includes('جرافيتو') && normRaw.includes('ناصع'))) {
    if (effectiveUnit === 'bucket') {
      const g3535b = findExactOrShortest(
        catalog,
        ['جرافيتو ابيض ناصع - بستلة'],
        (p) => p.normName.includes('ناصع') && p.normName.includes('بستله')
      );
      if (g3535b) return g3535b;
    }
    const g3535 = findExactOrShortest(
      catalog,
      ['جرافيتو ابيض ناصع 16ك ( 3535 )'],
      (p) => p.normName.includes('3535') && isNonCementGraffito(p)
    );
    if (g3535) return g3535;
  }
  if (normRaw.includes('3382')) {
    const g3382 = findCatalogByPredicate(catalog, (p) => p.normName.includes('3382'));
    if (g3382) return g3382;
  }
  if (normRaw.includes('كينورا')) {
    if (normRaw.includes('غامق')) {
      return findCatalogByPredicate(catalog, (p) => p.normName.includes('كينورا') && p.normName.includes('غامق'));
    }
    if (normRaw.includes('فاتح')) {
      return findCatalogByPredicate(catalog, (p) => p.normName.includes('كينورا') && p.normName.includes('فاتح'));
    }
    return findExactOrShortest(catalog, ['شيكاره جرافيتو كينورا'], (p) => p.normName.includes('كينورا'));
  }
  if (normRaw.includes('جرافيتو') && normRaw.includes('ابيض')) {
    const whiteG = findExactOrShortest(
      catalog,
      ['شيكارة جرافيتو ابيض ( 1026 )'],
      (p) => p.normName.includes('1026') && isNonCementGraffito(p)
    );
    if (whiteG) return whiteG;
  }

  // 3. Polish / Varnish (بولش / ورنيش) — strictly match unit (جالون 3ك vs بستلة 8ك/10ك) & grade
  if (normRaw.includes('بولش') || normRaw.includes('ورنيش')) {
    if (normRaw.includes('ارميد')) {
      return effectiveUnit === 'gallon'
        ? findExactOrShortest(catalog, ['جالون بولش ارميد'], (p) => isGallonCatalogProduct(p) && p.normName.includes('ارميد'))
        : findExactOrShortest(catalog, ['بستلة بولش ارميد'], (p) => isBucketCatalogProduct(p) && p.normName.includes('ارميد'));
    }
    if (effectiveUnit === 'gallon') {
      if (normRaw.includes('عالي') || normRaw.includes('عالى')) {
        return findExactOrShortest(
          catalog,
          ['جالون بولش عالى اللمعان', 'جالون بولش / ورنيش مائي'],
          (p) => isGallonCatalogProduct(p) && p.normName.includes('بولش')
        );
      }
      return findExactOrShortest(
        catalog,
        ['جالون بولش / ورنيش مائي'],
        (p) => isGallonCatalogProduct(p) && p.normName.includes('بولش')
      );
    }
    if (normRaw.includes('اقتصاد') || normRaw.includes('مائي') || normRaw.includes('مائى')) {
      if (itemWeight.includes('8')) {
        return findExactOrShortest(catalog, ['بستله بولش اقتصادي'], (p) => isBucketCatalogProduct(p) && p.normName.includes('اقتصاد') && p.weight.includes('8'));
      }
      return findExactOrShortest(
        catalog,
        ['بستلة بولش اقتصادي / ورنيش مائي', 'بستله بولش اقتصادي'],
        (p) => isBucketCatalogProduct(p) && p.normName.includes('بولش') && p.normName.includes('اقتصاد')
      );
    }
    return findExactOrShortest(
      catalog,
      ['بستلة بولش خارجي عالي اللمعان'],
      (p) => isBucketCatalogProduct(p) && p.normName.includes('بولش') && (p.normName.includes('عالي') || p.normName.includes('خارجي'))
    );
  }

  // 4. Bybond (بايبوند / بابيوند / بايوبوند) — distinguish 65/85% vs 70% عادي on ALL units!
  if (normRaw.includes('بايبوند') || normRaw.includes('بابيوند') || normRaw.includes('بايوبوند')) {
    const isRegular70 = normRaw.includes('عادي') || (normRaw.includes('70') && !normRaw.includes('65') && !normRaw.includes('85'));
    if (effectiveUnit === 'carton') {
      return isRegular70
        ? findExactOrShortest(catalog, ['كرتونة بايبوند 70% اكريليك'])
        : findExactOrShortest(catalog, ['كرتونة بايبوند 65 / 85 اكريليك', 'كرتونة بايبوند 70% اكريليك']);
    }
    if (effectiveUnit === 'gallon') {
      return isRegular70
        ? findExactOrShortest(catalog, ['جالون بايبوند عادي / 70% اكريليك'])
        : findExactOrShortest(
            catalog,
            ['جالون بايبوند 65 / 85% اكريليك', 'جالون بايبوند عادي / 70% اكريليك'],
            (p) => isGallonCatalogProduct(p) && p.normName.includes('بايبوند') && p.weight.includes('3')
          );
    }
    if (effectiveUnit === 'bucket') {
      return isRegular70
        ? findExactOrShortest(catalog, ['بستلة بايبوند عادي / 70% اكريليك'])
        : findExactOrShortest(catalog, ['بستلة بايبوند 65 / 85% اكريليك']);
    }
  }

  // 5. Sealer (سيلر) — strictly respect unit (بستلة 10ك vs جالون 3ك) & variant (شفاف/ابيض/ملون)
  if (normRaw.includes('سيلر')) {
    if (normRaw.includes('شفاف')) {
      return effectiveUnit === 'gallon'
        ? findExactOrShortest(catalog, ['جالون سيلر خارجي شفاف'])
        : findExactOrShortest(catalog, ['سيلر خارجي شفاف']);
    }
    if (normRaw.includes('ابيض')) {
      return findExactOrShortest(catalog, ['سيلر أبيض'], (p) => p.normName.includes('سيلر') && p.normName.includes('ابيض'));
    }
    if (normRaw.includes('غامق')) {
      return effectiveUnit === 'gallon'
        ? findExactOrShortest(catalog, ['جالون سيلر ملون غامق جالون ٣ك'])
        : findExactOrShortest(catalog, ['سيلر مائي غامق ملون']);
    }
    if (normRaw.includes('ملون') || normRaw.includes('كود') || /g\s*-?\s*\d+/i.test(normRaw)) {
      return effectiveUnit === 'gallon'
        ? findExactOrShortest(catalog, ['جالون سيلر ملون فاتح جالون ٣ك'])
        : findExactOrShortest(catalog, ['سيلر مائي فاتح ملون']);
    }
    return findExactOrShortest(catalog, ['سيلر أبيض']);
  }

  // 6. Roof insulator (عازل أسطح: بستلة 10ك = 990 vs جالون 3ك = 297!), Ceramic adhesive, Broa
  if (normRaw.includes('عازل')) {
    if (effectiveUnit === 'gallon') {
      return findExactOrShortest(
        catalog,
        ['جالون عازل اسطح'],
        (p) => p.normName.includes('عازل') && isGallonCatalogProduct(p)
      );
    }
    return findExactOrShortest(
      catalog,
      ['عازل اسطح'],
      (p) => p.normName.includes('عازل') && isBucketCatalogProduct(p)
    );
  }
  if (normRaw.includes('لاصق') || normRaw.includes('سيراميك')) {
    if (normRaw.includes('رصاص')) {
      return findExactOrShortest(catalog, ['شيكارة لاصق سيراميك رصاصي']);
    }
    return findExactOrShortest(
      catalog,
      ['شيكارة لاصق سيراميك ابيض'],
      (p) => p.normName.includes('لاصق') && p.normName.includes('سيراميك')
    );
  }
  if (normRaw.includes('بروه') || normRaw.includes('بروة')) {
    return findExactOrShortest(catalog, ['بروه تشطيب'], (p) => p.normName.includes('بروه'));
  }

  // 7. Super Plast / Eco Plast / Techno Plast / Nanotex / Byton / Bison putty / Acritex
  if (normRaw.includes('سوبر بلاست')) {
    const isColored = normRaw.includes('ملون') || normRaw.includes('كود') || /[gGhH]\s*-?\s*\d+|\b5\d{3}\b/.test(normRaw);
    if (unit === 'jumbo') return findCatalogByPredicate(catalog, (p) => p.normName.includes('جامبو') && p.normName.includes('سوبر بلاست'));
    if (unit === 'gallon') {
      if (normRaw.includes('غامق') || (isColored && !normRaw.includes('فاتح'))) {
        return findCatalogByPredicate(catalog, (p) => p.normName.includes('جالون') && p.normName.includes('سوبر بلاست') && p.normName.includes('غامق'));
      }
      if (normRaw.includes('فاتح')) {
        return findCatalogByPredicate(catalog, (p) => p.normName.includes('جالون') && p.normName.includes('سوبر بلاست') && p.normName.includes('فاتح'));
      }
      return findCatalogByPredicate(catalog, (p) => p.normName.includes('جالون') && p.normName.includes('سوبر بلاست') && !p.normName.includes('ملون'));
    }
    if (normRaw.includes('غامق') || (isColored && !normRaw.includes('فاتح'))) {
      return findCatalogByPredicate(catalog, (p) => p.normName.includes('بستله') && p.normName.includes('سوبر بلاست') && p.normName.includes('غامق'));
    }
    if (normRaw.includes('فاتح')) {
      return findCatalogByPredicate(catalog, (p) => p.normName.includes('بستله') && p.normName.includes('سوبر بلاست') && p.normName.includes('فاتح'));
    }
    return findCatalogByPredicate(catalog, (p) => p.normName.includes('بستله') && p.normName.includes('سوبر بلاست') && !p.normName.includes('ملون'));
  }

  if (normRaw.includes('معجون') || normRaw.includes('بايسون')) {
    const grade = normRaw.includes('1000') ? '1000' : normRaw.includes('500') ? '500' : '100';
    const uWord = unit === 'gallon' ? 'جالون' : unit === 'bucket' ? 'بستله' : 'شيكاره';
    return findCatalogByPredicate(
      catalog,
      (p) => p.normName.includes('بايسون') && p.normName.includes(grade) && p.normName.includes(uWord)
    );
  }

  // 8. Core Stone / Bystone 5xxx codes (5000–5999)
  const hasBystoneCode = /\b5\d{3}\b/.test(normRaw) || normRaw.includes('بايستون') || normRaw.includes('بيستون');
  if (hasBystoneCode) {
    if (effectiveUnit === 'gallon') {
      return findExactOrShortest(catalog, ['جالون بايستون'], (p) => isGallonCatalogProduct(p) && p.normName.includes('بايستون'));
    }
    if (effectiveUnit === 'bucket') {
      return findExactOrShortest(catalog, ['بستلة بايستون'], (p) => isBucketCatalogProduct(p) && p.normName.includes('بايستون'));
    }
    return findExactOrShortest(
      catalog,
      ['شيكاره بايستون', 'شيكارة بايستون'],
      (p) => isBagCatalogProduct(p) && p.normName.includes('بايستون')
    );
  }

  // 9. Core Graffito G-codes (G1..G99 / G-1..G-99 / reversed 17-G) — STRICT EXACT-FIRST + VARIANT FIREWALL!
  const hasGraffitoCode =
    /\bg\s*-?\s*\d{1,3}\b/i.test(normRaw) ||
    /\b\d{1,3}\s*-\s*g\b/i.test(normRaw) ||
    normRaw.includes('جرافيتو');
  if (hasGraffitoCode) {
    const isSuperAcrylic =
      normRaw.includes('سوبر') ||
      normRaw.includes('اكريليك') ||
      normPart1.includes('سوبر اكريليك') ||
      normPart1.includes('سوبر أكرليك');
    if (isSuperAcrylic) {
      if (effectiveUnit === 'bucket') {
        return findExactOrShortest(
          catalog,
          ['بستلة جرافيتو سوبر اكريليك'],
          (p) => p.normName.includes('بستله') && p.normName.includes('سوبر اكريليك')
        );
      }
      return findExactOrShortest(
        catalog,
        ['شيكارة جرافيتو سوبر اكريليك'],
        (p) => p.normName.includes('شيكاره') && p.normName.includes('سوبر اكريليك')
      );
    }
    const is20kg =
      itemWeight.includes('20') ||
      normRaw.includes('20ك') ||
      normPart1.includes('خلطه عاديه') ||
      normPart1.includes('خلطه عادية') ||
      normPart1.includes('20 ك') ||
      normPart1.includes('20ك');

    if (effectiveUnit === 'gallon') {
      return findExactOrShortest(catalog, ['جالون جرافيتو الحرمين']);
    }
    if (effectiveUnit === 'bucket') {
      if (is20kg && !itemWeight.includes('16')) {
        return findExactOrShortest(
          catalog,
          ['بستلة جرافيتو 20ك', 'بستله جرافيتو الحرمين'],
          (p) => isPlainBaseGraffito(p) && isBucketCatalogProduct(p) && p.weight.includes('20')
        );
      }
      return findExactOrShortest(
        catalog,
        ['بستلة جرافيتو 16ك'],
        (p) => isPlainBaseGraffito(p) && isBucketCatalogProduct(p) && p.weight.includes('16')
      );
    }
    if (is20kg && !itemWeight.includes('16')) {
      return findExactOrShortest(
        catalog,
        ['شيكارة جرافيتو الحرمين 20ك'],
        (p) => isPlainBaseGraffito(p) && isBagCatalogProduct(p) && (p.normName.includes('20ك') || p.weight.includes('20'))
      );
    }
    return findExactOrShortest(
      catalog,
      ['شيكارة جرافيتو 16ك'],
      (p) => isPlainBaseGraffito(p) && isBagCatalogProduct(p) && (p.normName.includes('16ك') || p.weight.includes('16'))
    );
  }

  // 10. Generic Arabic token scorer fallback against full catalog (NEVER cross-match bucket vs gallon or H00xx cement!)
  const stopWords = new Set(['عدد', 'كود', 'ش', 'ب', 'ج', 'من', 'على', 'وزن', 'ك', 'كجم', 'مللي']);
  const tokens = normRaw
    .replace(/[^\u0621-\u064Aa-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !stopWords.has(t));
  if (tokens.length >= 2) {
    let best: { p: CatalogProduct; score: number } | null = null;
    for (const p of catalog) {
      if (!isNonCementGraffito(p) && !normRaw.includes('اسمنت')) continue;
      if ((effectiveUnit === 'bucket' || effectiveUnit === 'jumbo') && isGallonCatalogProduct(p)) continue;
      if (effectiveUnit === 'gallon' && isBucketCatalogProduct(p)) continue;
      if (effectiveUnit === 'bag' && (isGallonCatalogProduct(p) || isBucketCatalogProduct(p))) continue;
      let score = 0;
      for (const tok of tokens) {
        if (p.normName.includes(tok)) score += 2;
      }
      if (matchesExpectedUnit(p, effectiveUnit)) {
        score += 2;
      }
      if (score >= 4 && (!best || score > best.score)) {
        best = { p, score };
      }
    }
    if (best) return best.p;
  }

  return null;
}

function canonicalArabicPersonName(s: string): string {
  return normalizeArabicName(s)
    .replace(/\bعبد\s+(?=[ء-ي])/g, 'عبد')
    .replace(/\bابو\s+(?=[ء-ي])/g, 'ابو')
    .replace(/\bام\s+(?=[ء-ي])/g, 'ام');
}

function resolveErpCustomerForOrder(
  customerRaw: string,
  erpCustomers: ErpCustomer[],
  aliases: CustomerAliasEntry[],
  distributorGroups: DistributorGroup[],
  learnedRules: LearnedPricingRule[]
): { customer: ErpCustomer | null; distributorName: string | null } {
  const normRaw = canonicalArabicPersonName(customerRaw);
  if (!normRaw) return { customer: null, distributorName: null };

  // 1. Check learned distributor links first
  for (const r of learnedRules) {
    if (r.type === 'distributor_link' && r.customerName && r.distributorName) {
      const rn = canonicalArabicPersonName(r.customerName);
      if (rn && (normRaw === rn || normRaw.includes(rn) || rn.includes(normRaw))) {
        const distCust = erpCustomers.find((c) => isDistributorCustomer(c.name, r.distributorName!)) || null;
        return { customer: distCust, distributorName: r.distributorName };
      }
    }
  }

  // 2. Check configured distributor groups
  const distMatch = findDistributorForCustomer(customerRaw, distributorGroups);
  if (distMatch) {
    const distCust = erpCustomers.find((c) => isDistributorCustomer(c.name, distMatch.distributor)) || null;
    return { customer: distCust, distributorName: distMatch.distributor };
  }

  // 3. Check saved customer aliases
  const alias = aliases.find((a) => canonicalArabicPersonName(a.rawBotName) === normRaw);
  if (alias) {
    const byId = alias.erpId ? erpCustomers.find((c) => c.id === alias.erpId) : null;
    const byName = erpCustomers.find((c) => canonicalArabicPersonName(c.name) === canonicalArabicPersonName(alias.erpName));
    if (byId || byName) return { customer: byId || byName || null, distributorName: null };
  }

  // 4. Direct exact match against ERP customers (prefer one with discount_rate > 0 if duplicates exist)
  const exactMatches = erpCustomers.filter((c) => canonicalArabicPersonName(c.name) === normRaw);
  if (exactMatches.length > 0) {
    exactMatches.sort((a, b) => Number(b.discount_rate || 0) - Number(a.discount_rate || 0));
    return { customer: exactMatches[0], distributorName: null };
  }

  // Safe partial match: require BOTH names to have >= 2 words so single-word "محمود" never steals "محمود شكري"
  const rawWords = normRaw.split(' ').filter(Boolean);
  if (rawWords.length >= 2) {
    const partialMatches = erpCustomers.filter((c) => {
      const cn = canonicalArabicPersonName(c.name);
      const cWords = cn.split(' ').filter(Boolean);
      if (cWords.length < 2 || cn.length < 6) return false;
      return cn.includes(normRaw) || normRaw.includes(cn);
    });
    if (partialMatches.length > 0) {
      partialMatches.sort((a, b) => Number(b.discount_rate || 0) - Number(a.discount_rate || 0));
      return { customer: partialMatches[0], distributorName: null };
    }

    // Strict 2-word prefix stem match (e.g. "محمود شكري" <-> "محمود شكر"), never matching on generic short tokens!
    const prefixMatches = erpCustomers.filter((c) => {
      const cn = canonicalArabicPersonName(c.name);
      const cWords = cn.split(' ').filter(Boolean);
      if (cWords.length < 2) return false;
      return (
        rawWords[0] === cWords[0] &&
        cWords[1].length >= 4 &&
        rawWords[1].length >= 4 &&
        (rawWords[1].startsWith(cWords[1]) || cWords[1].startsWith(rawWords[1]))
      );
    });
    if (prefixMatches.length > 0) {
      prefixMatches.sort((a, b) => Number(b.discount_rate || 0) - Number(a.discount_rate || 0));
      return { customer: prefixMatches[0], distributorName: null };
    }
  }

  return { customer: null, distributorName: null };
}

function getHistoricalDiscountRates(customerId: string | null, customerName: string | null, invoices: ErpInvoice[]): number[] {
  const rates: number[] = [];
  const normCust = canonicalArabicPersonName(customerName || '');
  for (const inv of invoices || []) {
    if (inv.status === 'cancelled') continue;
    const matchById = customerId && inv.customer_id === customerId;
    const matchByName = normCust && canonicalArabicPersonName(inv.customer_name || '') === normCust;
    if (!matchById && !matchByName) continue;
    const gross = Number(inv.gross_amount || 0);
    const disc = Number(inv.discount_amount || 0);
    if (gross > 0 && disc >= 0) {
      const pct = Math.round((disc / gross) * 1000) / 10; // e.g., 5, 7, 9, 4.9
      if (!rates.some((r) => Math.abs(r - pct) < 0.15)) {
        rates.push(pct);
      }
    }
  }
  return rates;
}

function findMatchingDepositTransfers(params: {
  customerRaw: string;
  erpCustomerName: string | null;
  distributorName: string | null;
  orderTsIso: string;
  neededDeposit: number;
  transfers: BotTransfer[];
}): { amount: number; ids: string[] } | null {
  const { customerRaw, erpCustomerName, distributorName, orderTsIso, neededDeposit, transfers } = params;
  if (neededDeposit <= 0) return null;
  const orderMs = new Date(orderTsIso).getTime() || Date.now();
  const names = [customerRaw, erpCustomerName || '', distributorName || '']
    .map((n) => canonicalArabicPersonName(n))
    .filter((n) => n.length >= 3);
  if (!names.length) return null;

  // Transfers within -7 days to +2 days of order
  const nearby = (transfers || []).filter((t) => {
    if (t.status === 'ملغي') return false;
    const tMs = new Date(t.message_ts).getTime();
    if (Number.isNaN(tMs)) return false;
    const diffDays = (tMs - orderMs) / 86_400_000;
    if (diffDays < -7 || diffDays > 2) return false;
    const tn = canonicalArabicPersonName(t.customer_name || '');
    if (!tn || tn.length < 3) return false;
    return names.some((n) => tn === n || (n.length >= 5 && tn.includes(n)) || (tn.length >= 5 && n.includes(tn)));
  });

  if (!nearby.length) return null;
  const tol = Math.max(35, neededDeposit * 0.01);

  // 1. Single transfer match
  for (const t of nearby) {
    const amt = Number(t.amount) || 0;
    if (Math.abs(amt - neededDeposit) <= tol) {
      return { amount: amt, ids: [t.id] };
    }
  }
  // 2. Pair of transfers sum match
  for (let i = 0; i < nearby.length; i++) {
    for (let j = i + 1; j < nearby.length; j++) {
      const sum = (Number(nearby[i].amount) || 0) + (Number(nearby[j].amount) || 0);
      if (Math.abs(sum - neededDeposit) <= tol) {
        return { amount: sum, ids: [nearby[i].id, nearby[j].id] };
      }
    }
  }
  // 3. Total nearby transfers sum match
  if (nearby.length >= 3) {
    const total = nearby.reduce((s, t) => s + (Number(t.amount) || 0), 0);
    if (Math.abs(total - neededDeposit) <= tol) {
      return { amount: total, ids: nearby.map((t) => t.id) };
    }
  }

  return null;
}

function findMatchingErpCollections(params: {
  customerRaw: string;
  erpCustomerId: string | null;
  erpCustomerName: string | null;
  distributorName: string | null;
  orderTsIso: string;
  neededDeposit: number;
  collections: ErpCollection[];
}): { amount: number; ids: string[]; methodLabel: string } | null {
  const { customerRaw, erpCustomerId, erpCustomerName, distributorName, orderTsIso, neededDeposit, collections } = params;
  if (neededDeposit <= 0 || !collections?.length) return null;
  const orderMs = new Date(orderTsIso).getTime() || Date.now();
  const names = [customerRaw, erpCustomerName || '', distributorName || '']
    .map((n) => canonicalArabicPersonName(n))
    .filter((n) => n.length >= 3);

  const nearby = collections.filter((c) => {
    const cMs = new Date(`${String(c.date || '').slice(0, 10)}T12:00:00Z`).getTime();
    if (Number.isNaN(cMs)) return false;
    const diffDays = (cMs - orderMs) / 86_400_000;
    if (diffDays < -7 || diffDays > 2) return false;
    if (erpCustomerId && c.customer_id === erpCustomerId) return true;
    const cn = canonicalArabicPersonName(c.customer_name || '');
    if (!cn || cn.length < 3) return false;
    return names.some((n) => cn === n || (n.length >= 5 && cn.includes(n)) || (cn.length >= 5 && n.includes(cn)));
  });

  if (!nearby.length) return null;
  const tol = Math.max(35, neededDeposit * 0.01);

  for (const c of nearby) {
    const amt = Number(c.amount) || 0;
    if (Math.abs(amt - neededDeposit) <= tol) {
      const isCash = /cash|نقد/i.test(String(c.method || ''));
      return { amount: amt, ids: [c.id], methodLabel: isCash ? 'نقدي بالـ ERP' : 'تحصيل بالـ ERP' };
    }
  }
  if (nearby.length >= 2) {
    const total = nearby.reduce((s, c) => s + (Number(c.amount) || 0), 0);
    if (Math.abs(total - neededDeposit) <= tol) {
      return { amount: total, ids: nearby.map((c) => c.id), methodLabel: 'تحصيلات بالـ ERP' };
    }
  }
  return null;
}

export function auditOrderPricing(params: {
  order: BotOrder;
  erpCache: ErpSyncCache;
  transfers: BotTransfer[];
  distributorGroups?: DistributorGroup[];
  customerAliases?: CustomerAliasEntry[];
  learnedRules?: LearnedPricingRule[];
}): PricingAuditResult {
  const {
    order,
    erpCache,
    transfers,
    distributorGroups = [],
    customerAliases = [],
    learnedRules = [],
  } = params;

  const catalog = buildCatalogIndex(erpCache.products || []);
  const rawPart1 = order.raw_part1 || '';
  const rawPart2 = order.raw_part2 || '';
  const combinedText = normalizeAlef(`${rawPart1}\n${rawPart2}`);

  // Re-parse Part 1 with per-item weight support when raw_part1 is available
  const reparsed = rawPart1 ? parsePart1(rawPart1) : null;
  const itemsToPrice: OrderItem[] = reparsed && reparsed.items.length > 0 ? reparsed.items : order.items || [];
  const effectiveOrderWeight = reparsed?.weight || order.weight || '';
  const effectiveCustomer =
    order.customer_name && !/خلط[ةه]\s*عادي[ةه]/.test(order.customer_name)
      ? order.customer_name
      : reparsed?.fullCustomerName || reparsed?.customerName || order.customer_name || '';

  const lines: PricedOrderLine[] = [];
  let grossTotal = 0;
  let qty20kgGraffito = 0;
  const unmappedItems: string[] = [];

  for (const it of itemsToPrice) {
    const qty = Number(it.quantity) || 0;
    if (qty <= 0) continue;
    // Skip free gift broa lines
    const normIt = normalizeAlef(it.raw || it.description || '').toLowerCase();
    if ((normIt.includes('هديه') || normIt.includes('مجانا') || normIt.includes('عينة') || normIt.includes('عينه')) && normIt.includes('بروه')) {
      continue;
    }

    const prod = resolveItemToErpProduct(it, effectiveOrderWeight, rawPart1, catalog, learnedRules);
    if (prod) {
      const lineTotal = round2(qty * prod.agentPrice);
      grossTotal = round2(grossTotal + lineTotal);
      if (prod.normName.includes('جرافيتو') && prod.normName.includes('20')) {
        qty20kgGraffito += qty;
      }
      lines.push({
        raw: it.raw || it.description,
        quantity: qty,
        weight: it.weight || effectiveOrderWeight,
        unitType: inferUnitType(it),
        matchedProductId: prod.id,
        matchedProductName: prod.name,
        unitPrice: prod.agentPrice,
        lineTotal,
        mapped: true,
      });
    } else {
      unmappedItems.push(it.raw || it.description);
      lines.push({
        raw: it.raw || it.description,
        quantity: qty,
        weight: it.weight || effectiveOrderWeight,
        unitType: inferUnitType(it),
        matchedProductId: null,
        matchedProductName: null,
        unitPrice: 0,
        lineTotal: 0,
        mapped: false,
      });
    }
  }

  const allItemsMapped = lines.length > 0 && unmappedItems.length === 0;
  const actualCollection = Number(order.collection_amount) || 0;

  // Resolve ERP customer + distributor
  const { customer: erpCust, distributorName } = resolveErpCustomerForOrder(
    effectiveCustomer,
    erpCache.customers || [],
    customerAliases,
    distributorGroups,
    learnedRules
  );

  // Build candidate discount rates
  const profileDiscountPct = erpCust && erpCust.discount_rate !== null && erpCust.discount_rate !== undefined
    ? Number(erpCust.discount_rate)
    : null;
  const historicalRates = getHistoricalDiscountRates(
    erpCust?.id || null,
    erpCust?.name || distributorName || effectiveCustomer,
    erpCache.recent_invoices || []
  );

  // Learned discount rules for this customer / distributor
  const normCustEff = normalizeArabicName(effectiveCustomer);
  const normErpCust = normalizeArabicName(erpCust?.name || '');
  const matchedDiscountRules = learnedRules.filter((r) => {
    if (r.type !== 'customer_discount' || r.discountPct === undefined) return false;
    if (r.customerName) {
      const rn = normalizeArabicName(r.customerName);
      const nameHit =
        (normCustEff && (normCustEff === rn || normCustEff.includes(rn) || rn.includes(normCustEff))) ||
        (normErpCust && (normErpCust === rn || normErpCust.includes(rn) || rn.includes(normErpCust)));
      if (!nameHit) return false;
    }
    if (r.productKeyword) {
      const kw = normalizeAlef(r.productKeyword).toLowerCase();
      if (!normalizeAlef(rawPart1).toLowerCase().includes(kw)) return false;
    }
    if (r.minQty && lines.reduce((s, l) => s + l.quantity, 0) < r.minQty) return false;
    return true;
  });

  const candidateRates: number[] = [];
  const pushRate = (r: number | null | undefined) => {
    if (r === null || r === undefined || Number.isNaN(r) || r < 0 || r > 25) return;
    if (!candidateRates.some((x) => Math.abs(x - r) < 0.15)) candidateRates.push(r);
  };

  for (const r of matchedDiscountRules) pushRate(r.discountPct);
  pushRate(profileDiscountPct);
  for (const r of historicalRates) pushRate(r);
  if (qty20kgGraffito >= 50) pushRate(9);
  if (!candidateRates.length) pushRate(0);

  const primaryDiscountPct = candidateRates[0] ?? 0;
  const primaryNet = round2(grossTotal * (1 - primaryDiscountPct / 100));

  // If no items could be priced OR catalog incomplete, mark unverifiable (never false-alarm!)
  if (lines.length === 0 || grossTotal <= 0 || !allItemsMapped) {
    return {
      orderId: order.id,
      customerRaw: effectiveCustomer,
      resolvedErpCustomer: erpCust?.name || null,
      resolvedDistributor: distributorName,
      lines,
      allItemsMapped,
      unmappedItems,
      grossTotal,
      profileDiscountPct,
      appliedDiscountPct: primaryDiscountPct,
      candidateDiscountPcts: candidateRates,
      expectedNetBeforeDeposit: primaryNet,
      matchedDepositAmount: 0,
      matchedDepositIds: [],
      expectedCollection: primaryNet,
      actualCollection,
      diff: round2(actualCollection - primaryNet),
      diffPct: primaryNet > 0 ? round2(((actualCollection - primaryNet) / primaryNet) * 100) : 0,
      status: 'unverifiable',
      shouldAlertOwner: false,
      explanationAr:
        lines.length === 0
          ? 'لم يتم استخراج أصناف قابلة للتسعير من الطلبية'
          : `يوجد ${unmappedItems.length} صنف غير مطابق لكتالوج الأسعار تلقائياً`,
    };
  }

  // Case 1: Zero collection ("خالص الثمن" / "بدون تحصيل" / عينة)
  const mentionsPrepaid = /خالص|مدفوع|تم\s*التحويل|محول|بدون\s*تحصيل/i.test(combinedText);
  const mentionsExempt = /عين[ةه]|مجان|هدي[ةه]|بدل\s*تالف|تعويض/i.test(combinedText);
  if (actualCollection === 0) {
    if (mentionsExempt) {
      return {
        orderId: order.id,
        customerRaw: effectiveCustomer,
        resolvedErpCustomer: erpCust?.name || null,
        resolvedDistributor: distributorName,
        lines,
        allItemsMapped,
        unmappedItems,
        grossTotal,
        profileDiscountPct,
        appliedDiscountPct: primaryDiscountPct,
        candidateDiscountPcts: candidateRates,
        expectedNetBeforeDeposit: primaryNet,
        matchedDepositAmount: 0,
        matchedDepositIds: [],
        expectedCollection: 0,
        actualCollection: 0,
        diff: 0,
        diffPct: 0,
        status: 'ok_exempt',
        shouldAlertOwner: false,
        explanationAr: 'طلبية عينة/هدية/تعويض بدون تحصيل',
      };
    }
    if (mentionsPrepaid) {
      for (const rate of candidateRates) {
        const net = round2(grossTotal * (1 - rate / 100));
        const dep = findMatchingDepositTransfers({
          customerRaw: effectiveCustomer,
          erpCustomerName: erpCust?.name || null,
          distributorName,
          orderTsIso: order.message_ts,
          neededDeposit: net,
          transfers,
        });
        const erpDep = !dep
          ? findMatchingErpCollections({
              customerRaw: effectiveCustomer,
              erpCustomerId: erpCust?.id || null,
              erpCustomerName: erpCust?.name || null,
              distributorName,
              orderTsIso: order.message_ts,
              neededDeposit: net,
              collections: erpCache.collections || [],
            })
          : null;
        if (dep || erpDep) {
          const hitAmt = dep ? dep.amount : erpDep!.amount;
          const hitIds = dep ? dep.ids : erpDep!.ids;
          return {
            orderId: order.id,
            customerRaw: effectiveCustomer,
            resolvedErpCustomer: erpCust?.name || null,
            resolvedDistributor: distributorName,
            lines,
            allItemsMapped,
            unmappedItems,
            grossTotal,
            profileDiscountPct,
            appliedDiscountPct: rate,
            candidateDiscountPcts: candidateRates,
            expectedNetBeforeDeposit: net,
            matchedDepositAmount: hitAmt,
            matchedDepositIds: hitIds,
            expectedCollection: 0,
            actualCollection: 0,
            diff: 0,
            diffPct: 0,
            status: 'ok_prepaid',
            shouldAlertOwner: false,
            explanationAr: dep
              ? `خالص الثمن — تم التحقق من وجود تحويل مطابق بقيمة ${hitAmt.toLocaleString('en-US')} ج.م`
              : `خالص الثمن — تم التحقق من وجود ${erpDep!.methodLabel} مطابق بقيمة ${hitAmt.toLocaleString('en-US')} ج.م`,
          };
        }
      }
      return {
        orderId: order.id,
        customerRaw: effectiveCustomer,
        resolvedErpCustomer: erpCust?.name || null,
        resolvedDistributor: distributorName,
        lines,
        allItemsMapped,
        unmappedItems,
        grossTotal,
        profileDiscountPct,
        appliedDiscountPct: primaryDiscountPct,
        candidateDiscountPcts: candidateRates,
        expectedNetBeforeDeposit: primaryNet,
        matchedDepositAmount: 0,
        matchedDepositIds: [],
        expectedCollection: primaryNet,
        actualCollection: 0,
        diff: round2(-primaryNet),
        diffPct: -100,
        status: 'prepaid_unverified',
        shouldAlertOwner: false, // Do not spam on prepaid where transfer may arrive separately / earlier
        explanationAr: 'مكتوب خالص الثمن/بدون تحصيل ولم يُرصد تحويل مطابق خلال آخر 7 أيام',
      };
    }
    return {
      orderId: order.id,
      customerRaw: effectiveCustomer,
      resolvedErpCustomer: erpCust?.name || null,
      resolvedDistributor: distributorName,
      lines,
      allItemsMapped,
      unmappedItems,
      grossTotal,
      profileDiscountPct,
      appliedDiscountPct: primaryDiscountPct,
      candidateDiscountPcts: candidateRates,
      expectedNetBeforeDeposit: primaryNet,
      matchedDepositAmount: 0,
      matchedDepositIds: [],
      expectedCollection: primaryNet,
      actualCollection: 0,
      diff: round2(-primaryNet),
      diffPct: -100,
      status: 'unverifiable',
      shouldAlertOwner: false,
      explanationAr: 'الطلبية بدون مبلغ تحصيل بعد',
    };
  }

  // Case 2: Exact or rounded match against any valid candidate discount rate (learned / profile / historical / bulk 9%)
  for (let i = 0; i < candidateRates.length; i++) {
    const rate = candidateRates[i];
    const net = round2(grossTotal * (1 - rate / 100));
    const tol = Math.max(15, net * 0.0075);
    const diff = round2(actualCollection - net);
    if (Math.abs(diff) <= tol) {
      const isLearned = matchedDiscountRules.some((r) => Math.abs((r.discountPct ?? -1) - rate) < 0.15);
      const isProfile = profileDiscountPct !== null && Math.abs(profileDiscountPct - rate) < 0.15;
      const isBulk = !isProfile && qty20kgGraffito >= 50 && Math.abs(rate - 9) < 0.15;
      const status: PricingAuditStatus = isLearned
        ? 'ok_learned_rule'
        : isProfile
          ? 'ok'
          : isBulk
            ? 'ok_bulk_tier'
            : 'ok_historical_discount';
      return {
        orderId: order.id,
        customerRaw: effectiveCustomer,
        resolvedErpCustomer: erpCust?.name || null,
        resolvedDistributor: distributorName,
        lines,
        allItemsMapped,
        unmappedItems,
        grossTotal,
        profileDiscountPct,
        appliedDiscountPct: rate,
        candidateDiscountPcts: candidateRates,
        expectedNetBeforeDeposit: net,
        matchedDepositAmount: 0,
        matchedDepositIds: [],
        expectedCollection: net,
        actualCollection,
        diff,
        diffPct: net > 0 ? round2((diff / net) * 100) : 0,
        status,
        shouldAlertOwner: false,
        matchedRuleSummary: isLearned ? matchedDiscountRules[0]?.summaryAr : undefined,
        explanationAr:
          status === 'ok'
            ? `مطابق تماماً لأسعار الكتالوج وخصم العميل (${rate}%)`
            : status === 'ok_bulk_tier'
              ? `مطابق بشريحة خصم الكميات للـ 20ك (${rate}%)`
              : status === 'ok_learned_rule'
                ? `مطابق بناءً على قاعدة متعلَّمة (${rate}%)`
                : `مطابق بناءً على نسبة الخصم التاريخية للعميل (${rate}%)`,
      };
    }
  }

  // Case 2.5 (Solution #1): Inline Cash / Office Deposit written right inside the Order text (e.g. "التحصيل 650\nعربون نقدي 1000")
  const inlineCashDeposit = extractCashDepositFromText(`${rawPart1}\n${rawPart2}`);
  if (inlineCashDeposit > 0) {
    const totalWithCash = round2(actualCollection + inlineCashDeposit);
    for (const rate of candidateRates) {
      const net = round2(grossTotal * (1 - rate / 100));
      const tol = Math.max(20, net * 0.0075);
      if (Math.abs(totalWithCash - net) <= tol) {
        const expCol = round2(net - inlineCashDeposit);
        const diff = round2(actualCollection - expCol);
        return {
          orderId: order.id,
          customerRaw: effectiveCustomer,
          resolvedErpCustomer: erpCust?.name || null,
          resolvedDistributor: distributorName,
          lines,
          allItemsMapped,
          unmappedItems,
          grossTotal,
          profileDiscountPct,
          appliedDiscountPct: rate,
          candidateDiscountPcts: candidateRates,
          expectedNetBeforeDeposit: net,
          matchedDepositAmount: inlineCashDeposit,
          matchedDepositIds: ['INLINE_CASH'],
          expectedCollection: expCol,
          actualCollection,
          diff,
          diffPct: expCol > 0 ? round2((diff / expCol) * 100) : 0,
          status: 'ok_after_deposit',
          shouldAlertOwner: false,
          explanationAr: `مطابق بعد احتساب عربون/دفعة نقدية بالمكتب (${inlineCashDeposit.toLocaleString('en-US')} ج.م) مذكورة برسالة الطلبية`,
        };
      }
    }
  }

  // Case 3: Check Deposit Deduction (Solution #2 WhatsApp Transfers/Cash + Solution #3 ERP Collections safety net!)
  for (const rate of candidateRates) {
    const net = round2(grossTotal * (1 - rate / 100));
    if (actualCollection < net - 30) {
      const neededDeposit = round2(net - actualCollection);
      const dep = findMatchingDepositTransfers({
        customerRaw: effectiveCustomer,
        erpCustomerName: erpCust?.name || null,
        distributorName,
        orderTsIso: order.message_ts,
        neededDeposit,
        transfers,
      });
      if (dep) {
        const expCol = round2(net - dep.amount);
        const diff = round2(actualCollection - expCol);
        return {
          orderId: order.id,
          customerRaw: effectiveCustomer,
          resolvedErpCustomer: erpCust?.name || null,
          resolvedDistributor: distributorName,
          lines,
          allItemsMapped,
          unmappedItems,
          grossTotal,
          profileDiscountPct,
          appliedDiscountPct: rate,
          candidateDiscountPcts: candidateRates,
          expectedNetBeforeDeposit: net,
          matchedDepositAmount: dep.amount,
          matchedDepositIds: dep.ids,
          expectedCollection: expCol,
          actualCollection,
          diff,
          diffPct: expCol > 0 ? round2((diff / expCol) * 100) : 0,
          status: 'ok_after_deposit',
          shouldAlertOwner: false,
          explanationAr: `مطابق بعد خصم عربون/دفعة مسجلة في جروب التحويلات بقيمة ${dep.amount.toLocaleString('en-US')} ج.م`,
        };
      }
      const erpDep = findMatchingErpCollections({
        customerRaw: effectiveCustomer,
        erpCustomerId: erpCust?.id || null,
        erpCustomerName: erpCust?.name || null,
        distributorName,
        orderTsIso: order.message_ts,
        neededDeposit,
        collections: erpCache.collections || [],
      });
      if (erpDep) {
        const expCol = round2(net - erpDep.amount);
        const diff = round2(actualCollection - expCol);
        return {
          orderId: order.id,
          customerRaw: effectiveCustomer,
          resolvedErpCustomer: erpCust?.name || null,
          resolvedDistributor: distributorName,
          lines,
          allItemsMapped,
          unmappedItems,
          grossTotal,
          profileDiscountPct,
          appliedDiscountPct: rate,
          candidateDiscountPcts: candidateRates,
          expectedNetBeforeDeposit: net,
          matchedDepositAmount: erpDep.amount,
          matchedDepositIds: erpDep.ids,
          expectedCollection: expCol,
          actualCollection,
          diff,
          diffPct: expCol > 0 ? round2((diff / expCol) * 100) : 0,
          status: 'ok_after_deposit',
          shouldAlertOwner: false,
          explanationAr: `مطابق بعد خصم ${erpDep.methodLabel} مسجل بقيمة ${erpDep.amount.toLocaleString('en-US')} ج.م`,
        };
      }
    }
  }

  // Case 4: Check Owner-Taught Shipping/Addon Rules
  for (const r of learnedRules) {
    if (r.type !== 'shipping_or_addon' || !r.deltaAmount) continue;
    const custOk =
      !r.customerName ||
      (normCustEff && normCustEff.includes(normalizeArabicName(r.customerName))) ||
      (normErpCust && normErpCust.includes(normalizeArabicName(r.customerName)));
    if (!custOk) continue;
    for (const rate of candidateRates) {
      const net = round2(grossTotal * (1 - rate / 100));
      const expectedWithAddon = round2(net + r.deltaAmount);
      if (Math.abs(actualCollection - expectedWithAddon) <= 25) {
        return {
          orderId: order.id,
          customerRaw: effectiveCustomer,
          resolvedErpCustomer: erpCust?.name || null,
          resolvedDistributor: distributorName,
          lines,
          allItemsMapped,
          unmappedItems,
          grossTotal,
          profileDiscountPct,
          appliedDiscountPct: rate,
          candidateDiscountPcts: candidateRates,
          expectedNetBeforeDeposit: net,
          matchedDepositAmount: 0,
          matchedDepositIds: [],
          expectedCollection: expectedWithAddon,
          actualCollection,
          diff: round2(actualCollection - expectedWithAddon),
          diffPct: expectedWithAddon > 0 ? round2(((actualCollection - expectedWithAddon) / expectedWithAddon) * 100) : 0,
          status: 'ok_learned_rule',
          shouldAlertOwner: false,
          matchedRuleSummary: r.summaryAr,
          explanationAr: `مطابق بناءً على قاعدة متعلَّمة: ${r.summaryAr}`,
        };
      }
    }
  }

  // Case 5: Check Old Balance Inclusion (actualCollection > expectedNet)
  const custBal = Number(erpCust?.current_balance || 0);
  const mentionsOldBalance = /قديم|سابق|رصيد|مديوني[ةه]/i.test(combinedText);
  for (const rate of candidateRates) {
    const net = round2(grossTotal * (1 - rate / 100));
    if (actualCollection > net + 30) {
      const excess = round2(actualCollection - net);
      if ((custBal > 0 && Math.abs(excess - custBal) <= 60) || mentionsOldBalance) {
        return {
          orderId: order.id,
          customerRaw: effectiveCustomer,
          resolvedErpCustomer: erpCust?.name || null,
          resolvedDistributor: distributorName,
          lines,
          allItemsMapped,
          unmappedItems,
          grossTotal,
          profileDiscountPct,
          appliedDiscountPct: rate,
          candidateDiscountPcts: candidateRates,
          expectedNetBeforeDeposit: net,
          matchedDepositAmount: 0,
          matchedDepositIds: [],
          expectedCollection: net,
          actualCollection,
          diff: excess,
          diffPct: net > 0 ? round2((excess / net) * 100) : 0,
          status: 'ok_old_balance',
          shouldAlertOwner: false,
          explanationAr: `التحصيل أعلى بـ ${excess.toLocaleString('en-US')} ج.م ويطابق رصيد/حساب قديم على العميل`,
        };
      }
      // Small shipping / broa addon (+50..+250) when text mentions shipping/broa
      if (excess >= 50 && excess <= 250 && /شحن|توصيل|موقف|نولون|بروه|بروة/i.test(combinedText)) {
        return {
          orderId: order.id,
          customerRaw: effectiveCustomer,
          resolvedErpCustomer: erpCust?.name || null,
          resolvedDistributor: distributorName,
          lines,
          allItemsMapped,
          unmappedItems,
          grossTotal,
          profileDiscountPct,
          appliedDiscountPct: rate,
          candidateDiscountPcts: candidateRates,
          expectedNetBeforeDeposit: net,
          matchedDepositAmount: 0,
          matchedDepositIds: [],
          expectedCollection: net,
          actualCollection,
          diff: excess,
          diffPct: net > 0 ? round2((excess / net) * 100) : 0,
          status: 'ok_shipping_addon',
          shouldAlertOwner: false,
          explanationAr: `فرق إضافي صغير (+${excess} ج.م) متوافق مع وجود شحن/بروة في الملاحظات`,
        };
      }
    }
  }

  // Case 6: Unknown customer (not in ERP, not a distributor) whose effective discount is a clean integer 1%-9%
  if (!erpCust && !distributorName && actualCollection < grossTotal) {
    const impliedDiscPct = round2(((grossTotal - actualCollection) / grossTotal) * 100);
    const nearestInt = Math.round(impliedDiscPct);
    if (nearestInt >= 1 && nearestInt <= 9) {
      const netAtInt = round2(grossTotal * (1 - nearestInt / 100));
      if (Math.abs(actualCollection - netAtInt) <= Math.max(15, netAtInt * 0.005)) {
        return {
          orderId: order.id,
          customerRaw: effectiveCustomer,
          resolvedErpCustomer: null,
          resolvedDistributor: null,
          lines,
          allItemsMapped,
          unmappedItems,
          grossTotal,
          profileDiscountPct: null,
          appliedDiscountPct: nearestInt,
          candidateDiscountPcts: [nearestInt],
          expectedNetBeforeDeposit: netAtInt,
          matchedDepositAmount: 0,
          matchedDepositIds: [],
          expectedCollection: netAtInt,
          actualCollection,
          diff: round2(actualCollection - netAtInt),
          diffPct: 0,
          status: 'ok_historical_discount',
          shouldAlertOwner: false,
          explanationAr: `عميل غير مسجل بالـ ERP وحُسب بخصم صحيح (${nearestInt}%)`,
        };
      }
    }
  }

  // Pick closest candidate rate for clearest reporting
  let bestRate = primaryDiscountPct;
  let bestNet = primaryNet;
  let bestAbsDiff = Math.abs(actualCollection - primaryNet);
  for (const rate of candidateRates) {
    const net = round2(grossTotal * (1 - rate / 100));
    const absD = Math.abs(actualCollection - net);
    if (absD < bestAbsDiff) {
      bestAbsDiff = absD;
      bestRate = rate;
      bestNet = net;
    }
  }

  const diff = round2(actualCollection - bestNet);
  const diffPct = bestNet > 0 ? round2((diff / bestNet) * 100) : 0;
  const shouldAlertOwner = Math.abs(diff) >= 50 && Math.abs(diffPct) >= 2.5;

  const dirLabel = diff < 0 ? 'أقل من المتوقع بـ' : 'أعلى من المتوقع بـ';
  return {
    orderId: order.id,
    customerRaw: effectiveCustomer,
    resolvedErpCustomer: erpCust?.name || null,
    resolvedDistributor: distributorName,
    lines,
    allItemsMapped,
    unmappedItems,
    grossTotal,
    profileDiscountPct,
    appliedDiscountPct: bestRate,
    candidateDiscountPcts: candidateRates,
    expectedNetBeforeDeposit: bestNet,
    matchedDepositAmount: 0,
    matchedDepositIds: [],
    expectedCollection: bestNet,
    actualCollection,
    diff,
    diffPct,
    status: 'mismatch',
    shouldAlertOwner,
    explanationAr: `التحصيل المكتوب (${actualCollection.toLocaleString('en-US')} ج.م) ${dirLabel} ${Math.abs(diff).toLocaleString('en-US')} ج.م (${Math.abs(diffPct)}%) مقارنة بصافي الكتالوج بعد خصم ${bestRate}% (${bestNet.toLocaleString('en-US')} ج.م)`,
  };
}
