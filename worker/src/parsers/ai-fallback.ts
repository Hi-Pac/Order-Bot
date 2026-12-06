import { z } from 'zod';
import { env, isBotSupabaseConfigured, isGeminiConfigured } from '../config/env';
import { loadErpCache } from '../lib/erp-client';
import { logger } from '../lib/logger';
import { getBotSupabase } from '../lib/supabase';
import { getHitlLearningLog, registerHitlLearningInvalidator } from '../services/hitl-approval';
import { normalizeArabicDigits } from './normalize';
import { ParsedOrder } from './order-parser';

const AiOrderSchema = z.object({
  isOrder: z.boolean(),
  confidence: z.number().min(0).max(1),
  customerName: z.string().default(''),
  shopName: z.string().default(''),
  phone: z.string().default(''),
  address: z.string().default(''),
  orderDate: z.string().default(''),
  weight: z.string().default(''),
  texture: z.string().default(''),
  collectionAmount: z.number().nonnegative().default(0),
  items: z
    .array(
      z.object({
        quantity: z.number().int().positive().default(1),
        description: z.string().default(''),
        raw: z.string().default(''),
      })
    )
    .default([]),
  gifts: z.array(z.string()).default([]),
  shippingNotes: z.array(z.string()).default([]),
  notes: z.array(z.string()).default([]),
});

export interface AiOrderFallbackResult {
  order: ParsedOrder;
  confidence: number;
  needsReview: boolean;
}

const BASE_ORDER_AI_PROMPT = `أنت محلل طلبيات خبير خاص بفرع "وسط الدلتا" لشركة الحرمين للدهانات ومواد البناء (سافيتو، جرافيتو، جرانيت، بلاستيك، سيلر، ورنيش، بايبوند).
اختصارات ومصطلحات موظفي الفرع الشائعة:
- "ش" = شكارة / شيكارة، "ب" = بستلة، "ج" = جردل، "ك" = كيلو (مثل وزن 10 ك أو 16 ك أو 20 ك).
- "حصوة الكتالوج" أو "حصوة 1 مللي / 2 مللي" = نوع الحصوة (texture).
- "بروه" / "بروه هدية" / "كتالوج" = هدايا (gifts).
- "ت بتاريخ" أو "بتاريخ" = تاريخ التنفيذ المطلوب (orderDate).
- "موقف ..." / "شحن ..." = تعليمات الشحن (shippingNotes).
- "ا/" أو "أ/" أو "م/" أو "الحاج/" أو "محل ..." = اسم العميل أو المحل.

اقرأ رسالة الواتساب التالية وحدد هل هي طلبية توريد فعلية أم مجرد دردشة عادية.
أعد JSON فقط بدون markdown بهذه البنية:
{
  "isOrder": true/false,
  "confidence": 0.0-1.0,
  "customerName": "",
  "shopName": "",
  "phone": "01xxxxxxxxx أو فارغ",
  "address": "",
  "orderDate": "",
  "weight": "",
  "texture": "",
  "collectionAmount": 0,
  "items": [{"quantity": 1, "description": "", "raw": ""}],
  "gifts": [],
  "shippingNotes": [],
  "notes": []
}
قواعد صارمة:
- إذا كانت الرسالة مجرد سؤال أو تحية أو رد قصير بدون طلب بضاعة، اجعل isOrder = false.
- حول الأرقام العربية إلى إنجليزية. لا تضع رقم الهاتف أبداً في collectionAmount.
- إذا كانت هناك معلومة ناقصة أو غير مؤكدة خفّض قيمة confidence لأقل من 0.90.`;

let dynamicContextCache: { text: string; loadedAt: number } | null = null;
const EXAMPLES_TTL_MS = 30 * 60 * 1000;

registerHitlLearningInvalidator(() => {
  dynamicContextCache = null;
});

/**
 * Dynamic Few-Shot Learning:
 * Pulls real completed employee orders from Supabase + top ERP customer names
 * so Gemini adapts automatically to Mid-Delta employees' exact writing style & dialect.
 */
async function buildDynamicEmployeeStyleContext(): Promise<string> {
  if (!isBotSupabaseConfigured()) return '';
  if (dynamicContextCache && Date.now() - dynamicContextCache.loadedAt < EXAMPLES_TTL_MS) {
    return dynamicContextCache.text;
  }

  try {
    const sb = getBotSupabase();
    const { data: recentOrders } = await sb
      .from('bot_orders')
      .select('raw_part1, raw_part2, customer_name, shop_name, phone, address, items, weight, texture, gifts, collection_amount')
      .eq('is_complete', true)
      .eq('ai_parsed', false)
      .neq('raw_part1', '')
      .order('message_ts', { ascending: false })
      .limit(30);

    const picked: typeof recentOrders = [];
    const seenSendersOrCustomers = new Set<string>();
    for (const o of recentOrders || []) {
      const key = String(o.customer_name || '').slice(0, 12);
      if (key && seenSendersOrCustomers.has(key)) continue;
      if (String(o.raw_part1 || '').length < 25) continue;
      seenSendersOrCustomers.add(key);
      picked.push(o);
      if (picked.length >= 5) break;
    }

    const parts: string[] = [];
    if (picked.length > 0) {
      parts.push('\nأمثلة حقيقية من أسلوب كتابة موظفي فرع وسط الدلتا وتحليلها الصحيح:');
      picked.forEach((ex, idx) => {
        const rawCombined = ex.raw_part2 ? `${ex.raw_part1}\n${ex.raw_part2}` : ex.raw_part1;
        const expected = {
          isOrder: true,
          confidence: 0.98,
          customerName: ex.customer_name || '',
          shopName: ex.shop_name || '',
          phone: ex.phone || '',
          address: ex.address || '',
          weight: ex.weight || '',
          texture: ex.texture || '',
          collectionAmount: Number(ex.collection_amount) || 0,
          items: Array.isArray(ex.items) ? ex.items.slice(0, 4) : [],
          gifts: Array.isArray(ex.gifts) ? ex.gifts.slice(0, 2) : [],
        };
        parts.push(`مثال ${idx + 1}:\nالرسالة:\n${String(rawCombined).slice(0, 280)}\nالتحليل:\n${JSON.stringify(expected)}`);
      });
    }

    const erpCache = await loadErpCache().catch(() => null);
    if (erpCache && erpCache.customers.length > 0) {
      const sampleNames = erpCache.customers
        .slice(0, 40)
        .map((c) => c.name)
        .filter(Boolean)
        .join('، ');
      if (sampleNames) {
        parts.push(`\nنماذج من أسماء عملاء الفرع المسجلين في الـ ERP للاستئناس الإملائي: ${sampleNames}`);
      }
    }

    // Active Learning from Owner's Telegram HITL Feedback ("ليست مشكلة")
    const learningLog = await getHitlLearningLog().catch(() => []);
    const falsePositives = learningLog.filter((l) => l.decision === 'rejected_not_issue').slice(0, 8);
    if (falsePositives.length > 0) {
      parts.push('\nتوجيهات تعلمها البوت من مراجعة المدير (رسائل طبيعية وليست أخطاء — راعِ هذا الأسلوب):');
      falsePositives.forEach((fp, i) => {
        parts.push(`${i + 1}) [${fp.groupName}] "${fp.rawMessage.slice(0, 140)}" (كان البوت يظنها: ${fp.detectedReason})`);
      });
    }

    const built = parts.join('\n');
    dynamicContextCache = { text: built, loadedAt: Date.now() };
    return built;
  } catch (err) {
    logger.warn({ err }, 'Could not load dynamic few-shot examples from Supabase');
    return dynamicContextCache?.text || '';
  }
}

/**
 * Gemini Flash structured fallback for orders that fail deterministic regex parsing.
 * Only called when regex fails AND message looks potentially order-related (length >= 20).
 */
export async function parseOrderWithAiFallback(text: string): Promise<AiOrderFallbackResult | null> {
  if (!isGeminiConfigured()) return null;
  const trimmed = (text || '').trim();
  if (trimmed.length < 20) return null;

  const norm = normalizeArabicDigits(trimmed).toLowerCase();
  const hasOrderHint =
    /(?:شكار|شيكار|بستل|جردل|كود|طلب|اوردر|أوردر|تحصيل|عنوان|موقف|شحن|حصو|كتالوج|وزن|بضاع|توصيل|\d{2,})/.test(norm);
  if (!hasOrderHint) return null;

  try {
    const dynamicStyleExamples = await buildDynamicEmployeeStyleContext();
    const fullPrompt = `${BASE_ORDER_AI_PROMPT}${dynamicStyleExamples}\n\nالرسالة المطلوب تحليلها الآن:\n${trimmed}`;

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_TEXT_MODEL}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: fullPrompt }] }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
        },
      }),
    });

    if (!res.ok) {
      logger.warn({ status: res.status }, 'Gemini AI order fallback HTTP error');
      return null;
    }

    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const raw = json.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (!raw) return null;

    const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    const parsed = AiOrderSchema.parse(JSON.parse(cleaned));

    if (!parsed.isOrder || parsed.confidence < 0.55) {
      return null;
    }

    const fullCustomer =
      parsed.shopName && parsed.customerName
        ? `${parsed.customerName} - ${parsed.shopName}`
        : parsed.customerName || parsed.shopName || '';

    const order: ParsedOrder = {
      rawPart1: trimmed,
      rawPart2: '',
      items: parsed.items.map((it) => ({
        quantity: it.quantity,
        description: it.description,
        raw: it.raw || `${it.quantity} ${it.description}`,
      })),
      weight: parsed.weight,
      texture: parsed.texture,
      orderDate: parsed.orderDate,
      address: parsed.address,
      customerName: fullCustomer,
      shopName: parsed.shopName,
      fullCustomerName: fullCustomer,
      notes: parsed.notes,
      gifts: parsed.gifts,
      shippingNotes: parsed.shippingNotes,
      collectionAmount: parsed.collectionAmount,
      phone: normalizeArabicDigits(parsed.phone).replace(/[^0-9]/g, ''),
      isComplete: Boolean(fullCustomer && (parsed.phone || parsed.collectionAmount > 0)),
    };

    return {
      order,
      confidence: parsed.confidence,
      needsReview: parsed.confidence < 0.9,
    };
  } catch (err) {
    logger.warn({ err }, 'Gemini AI order fallback failed safely');
    return null;
  }
}

const AiTransferSchema = z.object({
  isTransfer: z.boolean(),
  confidence: z.number().min(0).max(1),
  movementType: z.enum(['وارد', 'صادر']).default('وارد'),
  customerName: z.string().default(''),
  amount: z.number().nonnegative().default(0),
  methodKey: z.enum(['فودافون1', 'فودافون2', 'محفظة', 'انستاباي', 'بنكي', 'نقدي', 'شيك', '']).default(''),
  recipient: z.string().default(''),
  statement: z.string().default(''),
});

export interface AiTransferFallbackResult {
  movementType: 'وارد' | 'صادر';
  isOutflow: boolean;
  customerName: string;
  amount: number;
  methodKey: string;
  method: string;
  recipient: string;
  channel: string;
  accountType: string;
  statement: string;
  confidence: number;
  needsReview: boolean;
}

const BASE_TRANSFER_AI_PROMPT = `أنت محلل تحويلات مالية خبير لفرع "وسط الدلتا" لشركة الحرمين للدهانات.
اقرأ رسالة الواتساب التالية (قد تكون سطورها غير مرتبة أو بصيغة حرة) وحدد هل هي إشعار تحويل/منصرف مالي حقيقي أم مجرد دردشة.
الحسابات المعروفة:
- فودافون1 (خط 1 المكتب: 01015013929) | فودافون2 (خط 2 المكتب: 01010632760) | محفظة (محفظة المكتب)
- أ/ محمد أبو العز (01099009123) | أ/ محمد عادل (01007700721 / 01019800238)
- المصنع (تحويل بنكي مباشر أو منصرف صادر للمصنع)

أعد JSON فقط بدون markdown:
{
  "isTransfer": true/false,
  "confidence": 0.0-1.0,
  "movementType": "وارد" | "صادر",
  "customerName": "اسم العميل أو الراسل",
  "amount": 0,
  "methodKey": "فودافون1" | "فودافون2" | "محفظة" | "انستاباي" | "بنكي" | "نقدي" | "شيك" | "",
  "recipient": "فودافون 1 | فودافون 2 | محفظة المكتب | أ/ محمد أبو العز | أ/ محمد عادل | المصنع",
  "statement": "البيان أو تحصيل / دفعة"
}
قواعد: لا تضع رقم هاتف (01xxxxxxxxx) كمبلغ أبداً. إذا كانت الرسالة مجرد سؤال أو دردشة أو ملخص إجمالي لعدة تحويلات اجعل isTransfer = false.`;

export async function parseTransferWithAiFallback(text: string): Promise<AiTransferFallbackResult | null> {
  if (!isGeminiConfigured()) return null;
  const trimmed = (text || '').trim();
  if (trimmed.length < 10) return null;
  const norm = normalizeArabicDigits(trimmed);
  const noPhones = norm.replace(/01[0125]\d{8}/g, ' ');
  if (!/\d{2,7}/.test(noPhones)) return null;

  try {
    const dynamicStyle = await buildDynamicEmployeeStyleContext();
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_TEXT_MODEL}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                text: `${BASE_TRANSFER_AI_PROMPT}${dynamicStyle ? `\n${dynamicStyle.slice(0, 1500)}` : ''}\n\nرسالة التحويل:\n"""\n${norm}\n"""`,
              },
            ],
          },
        ],
        generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
      }),
    });
    if (!response.ok) return null;

    const json = (await response.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const rawJson = json.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (!rawJson) return null;

    const cleaned = rawJson.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    const parsed = AiTransferSchema.parse(JSON.parse(cleaned));
    if (!parsed.isTransfer || parsed.confidence < 0.72 || parsed.amount <= 0) return null;

    const methodMap: Record<string, string> = {
      فودافون1: 'فودافون كاش',
      فودافون2: 'فودافون كاش',
      محفظة: 'فودافون كاش',
      انستاباي: 'إنستاباي',
      بنكي: 'تحويل بنكي',
      نقدي: 'نقدي',
      شيك: 'شيك',
    };
    const isOutflow = parsed.movementType === 'صادر';
    const rec =
      parsed.recipient ||
      (parsed.methodKey === 'فودافون1' ? 'فودافون 1' : parsed.methodKey === 'فودافون2' ? 'فودافون 2' : 'محفظة المكتب');
    const accountType =
      parsed.methodKey === 'فودافون1'
        ? 'محفظة_المكتب_1'
        : parsed.methodKey === 'فودافون2'
          ? 'محفظة_المكتب_2'
          : rec.includes('أبو العز') || rec.includes('ابو العز')
            ? 'محمد_ابوالعز'
            : rec.includes('عادل')
              ? 'محمد_عادل'
              : rec.includes('مصنع')
                ? 'مصنع'
                : 'محفظة_المكتب';
    const channel =
      parsed.methodKey === 'فودافون1'
        ? 'فودافون كاش - خط 1'
        : parsed.methodKey === 'فودافون2'
          ? 'فودافون كاش - خط 2'
          : rec.includes('أبو العز') || rec.includes('ابو العز')
            ? 'أ/ محمد أبو العز'
            : rec.includes('عادل')
              ? 'أ/ محمد عادل'
              : methodMap[parsed.methodKey] || 'فودافون كاش';

    return {
      movementType: parsed.movementType,
      isOutflow,
      customerName: parsed.customerName || (isOutflow ? 'محفظة المكتب' : 'عميل'),
      amount: parsed.amount,
      methodKey: parsed.methodKey,
      method: methodMap[parsed.methodKey] || 'فودافون كاش',
      recipient: rec,
      channel,
      accountType,
      statement: parsed.statement || (isOutflow ? 'دفعة للمصنع' : 'تحصيل / دفعة'),
      confidence: parsed.confidence,
      needsReview: parsed.confidence < 0.9,
    };
  } catch (err) {
    logger.warn({ err }, 'Gemini AI transfer fallback failed safely');
    return null;
  }
}
