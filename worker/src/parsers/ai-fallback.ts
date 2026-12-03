import { z } from 'zod';
import { env, isGeminiConfigured } from '../config/env';
import { logger } from '../lib/logger';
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

const ORDER_AI_PROMPT = `أنت محلل طلبيات توريد دهانات ومواد بناء (شكائر، بستلات، جرادل، أكواد ألوان، حصوة).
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
قواعد:
- إذا كانت الرسالة مجرد سؤال أو تحية أو رد قصير بدون طلب بضاعة، اجعل isOrder = false.
- حول الأرقام العربية إلى إنجليزية. لا تضع رقم الهاتف في collectionAmount.
- إذا كانت هناك معلومة ناقصة أو غير مؤكدة خفّض قيمة confidence لأقل من 0.90.`;

/**
 * Gemini Flash structured fallback for orders that fail deterministic regex parsing.
 * Only called when regex fails AND message looks potentially order-related (length >= 20).
 */
export async function parseOrderWithAiFallback(text: string): Promise<AiOrderFallbackResult | null> {
  if (!isGeminiConfigured()) return null;
  const trimmed = (text || '').trim();
  if (trimmed.length < 20) return null;

  // Cheap pre-filter so casual chat ("تمام يا هندسة", "ماشي شكراً") never invokes Gemini API
  const norm = normalizeArabicDigits(trimmed).toLowerCase();
  const hasOrderHint =
    /(?:شكار|شيكار|بستل|جردل|كود|طلب|اوردر|أوردر|تحصيل|عنوان|موقف|شحن|حصو|كتالوج|وزن|بضاع|توصيل|\d{2,})/.test(norm);
  if (!hasOrderHint) return null;

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_TEXT_MODEL}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: `${ORDER_AI_PROMPT}\n\nالرسالة:\n${trimmed}` }] }],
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
