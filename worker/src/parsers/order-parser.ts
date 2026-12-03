import { OrderItem } from '../types/models';
import { cleanText, normalizeArabicDigits } from './normalize';

export interface ParsedOrderPart1 {
  rawPart1: string;
  items: OrderItem[];
  weight: string;
  texture: string;
  orderDate: string;
  address: string;
  customerName: string;
  shopName: string;
  fullCustomerName: string;
  notes: string[];
  gifts: string[];
  shippingNotes: string[];
}

export interface ParsedOrderPart2 {
  rawPart2: string;
  collectionAmount: number;
  phone: string;
}

export interface ParsedOrder extends ParsedOrderPart1, ParsedOrderPart2 {
  isComplete: boolean;
}

export type QuickOrderCommand =
  | { type: 'amount'; value: number }
  | { type: 'phone'; value: string }
  | { type: 'cancel' }
  | null;

export function isOrderPart1(text: string): boolean {
  if (!text) return false;
  const t = normalizeArabicDigits(text).toLowerCase();
  const hasItemOrWeight =
    t.includes('كود') ||
    t.includes('شكار') ||
    t.includes('شيكار') ||
    t.includes('بستل') ||
    t.includes('جردل') ||
    t.includes('وزن') ||
    t.includes('حصو') ||
    t.includes('عدد');

  const hasContext =
    t.includes('العنوان') ||
    t.includes('عنوان') ||
    t.includes('ا/') ||
    t.includes('أ/') ||
    t.includes('م/') ||
    t.includes('د/') ||
    t.includes('محل') ||
    t.includes('معرض') ||
    t.includes('بتاريخ') ||
    t.includes('شحن');

  return hasItemOrWeight && hasContext;
}

/**
 * Normalizes Eastern Arabic digits (٠-٩) BEFORE checking regexes so messages like
 * "التحصيل ١٦٨٥" (without a phone number) are always detected reliably.
 */
export function isOrderPart2(text: string): boolean {
  if (!text) return false;
  const norm = normalizeArabicDigits(text);
  const hasCollection = /(?:ال)?تحصيل\s*[:/\-\t]*[\d,.]+/i.test(norm);
  const hasPhone = /(01[0125]\d{8})/i.test(norm);
  return hasCollection || (hasPhone && norm.length < 100);
}

export function parseQuickOrderCommand(body: string): QuickOrderCommand {
  const norm = normalizeArabicDigits(cleanText(body));
  const mAmount = norm.match(/^(?:تعديل|تغيير|تحديث)\s*(?:التحصيل|المبلغ|المطلوب)?\s*[:/\-]?\s*(\d+(?:\.\d+)?)/);
  if (mAmount) {
    return { type: 'amount', value: parseFloat(mAmount[1]) };
  }
  const mPhone = norm.match(/^(?:تعديل|تغيير|تحديث)\s*(?:الهاتف|التليفون|الموبايل|الرقم)\s*[:/\-]?\s*(01[0125]\d{8})/);
  if (mPhone) {
    return { type: 'phone', value: mPhone[1] };
  }
  if (/^(?:إلغاء|الغاء)\s*(?:الطلب|الطلبية|الطلبيه|الاوردر)?$/i.test(norm)) {
    return { type: 'cancel' };
  }
  return null;
}

export function parsePart1(text: string): ParsedOrderPart1 {
  const result: ParsedOrderPart1 = {
    rawPart1: text,
    items: [],
    weight: '',
    texture: '',
    orderDate: '',
    address: '',
    customerName: '',
    shopName: '',
    fullCustomerName: '',
    notes: [],
    gifts: [],
    shippingNotes: [],
  };

  const lines = cleanText(text)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    const normLine = normalizeArabicDigits(line);

    const dateMatch = normLine.match(/(?:ت\s*)?بتاريخ\s*[:/]?\s*([0-9]{1,2}[/-][0-9]{1,2}[/-][0-9]{2,4})/);
    if (dateMatch) {
      result.orderDate = dateMatch[1];
      continue;
    }

    const addressMatch = line.match(/العنوان\s*[:/]\s*(.+)/);
    if (addressMatch) {
      result.address = addressMatch[1].trim();
      continue;
    }

    const shopMatch = line.match(/^(?:محل|معرض|مؤسسة|مؤسسه|شركة|شركه|مخزن|توكيل)\s+([^\n]+)/);
    if (shopMatch) {
      result.shopName = line.trim();
      continue;
    }

    const nameMatch = line.match(
      /^(?:ا|أ|م|د|ك|السيد|الاستاذ|الأستاذ|المهندس|الباشمهندس|المقاول|المعلم|الاسطى|الأسطى|العميل|الحاج|الحاجة|الحاجه|حاج|الشيخ|عم)\s*[/:]\s*(.+)/
    );
    if (nameMatch) {
      result.customerName = line.trim();
      continue;
    }

    const strippedNameCandidate = line.replace(/^[◀️⬅️➡️▶️📌⚠️•\-\s]+/, '').trim();
    if (
      !result.customerName &&
      /^(?:الحاج|الحاجة|الحاجه|الشيخ|المعلم|الاسطى|الأسطى|صنايعي|صنايعى)\s+/.test(strippedNameCandidate) &&
      !/كود|عدد|وزن/.test(strippedNameCandidate)
    ) {
      result.customerName = strippedNameCandidate;
      continue;
    }

    const weightMatch = normLine.match(/وزن\s*(?:الشي?كار[ةه]|البستل[ةه]|البرميل|الجردل|العلب[ةه])\s*[:/]?\s*([^\n]+)/);
    if (weightMatch) {
      result.weight = weightMatch[1].trim();
      continue;
    }

    if (line.includes('حصوة') || line.includes('حصوه')) {
      result.texture = line.replace(/^[-\s]+/, '').trim();
      continue;
    }

    const isItemCandidate = normLine.includes('عدد') || (normLine.includes('كود') && /\d/.test(normLine));
    const isArrowLine = /[◀️⬅️➡️▶️📌⚠️•\-]/.test(line[0]) && !isItemCandidate;
    if (
      isArrowLine ||
      line.includes('هديه') ||
      line.includes('هدية') ||
      line.includes('بروه') ||
      (line.includes('كتالوج') && !line.includes('حصو')) ||
      line.includes('شحن')
    ) {
      const cleaned = line.replace(/^[◀️⬅️➡️▶️📌⚠️•\-\s]+/, '').trim();
      if (cleaned.includes('هديه') || cleaned.includes('هدية') || cleaned.includes('بروه') || cleaned.includes('كتالوج')) {
        result.gifts.push(cleaned);
        continue;
      }
      if (cleaned.includes('شحن') || cleaned.includes('موقف') || cleaned.includes('توصيل')) {
        result.shippingNotes.push(cleaned);
        continue;
      }
      result.notes.push(cleaned);
      continue;
    }

    const cleanItemLine = normLine.replace(/^[◀️⬅️➡️▶️📌⚠️•\-\s]+/, '').trim();
    const itemMatch = cleanItemLine.match(/(?:-\s*)?عدد\s*(\d+)\s*(?:[^\n]*?)\s*(كود\s*[\w\d]+|[^\n]+)?/i);
    if (
      itemMatch &&
      (cleanItemLine.includes('كود') || cleanItemLine.includes('ب') || cleanItemLine.includes('ش') || cleanItemLine.includes('عدد'))
    ) {
      result.items.push({
        quantity: parseInt(itemMatch[1], 10),
        description: cleanItemLine.replace(/^(?:-\s*)?عدد\s*\d+\s*/, '').trim(),
        raw: cleanItemLine,
      });
      continue;
    }

    if (cleanItemLine.includes('كود') && /\d/.test(cleanItemLine)) {
      result.items.push({
        quantity: 1,
        description: cleanItemLine,
        raw: cleanItemLine,
      });
      continue;
    }

    const isInstructionOrNote =
      /(?:برجاء|يرجى|يرجي|خروج|تخرج|يخرج|للاهمي[ةه]|للأهمي[ةه]|القصو[ىي]|ضرور[ىي]|ملاحظ|ملحوظ|توصيل|استعجال|الاتصال|التواصل|الفرع|التحصيل|السبت|الاحد|الأحد|الاثنين|الاتنين|الثلاثاء|التلات|الاربعاء|الأربعاء|الخميس|الجمعه|الجمعة|وزن|شي?كار|بستل|برميل|جردل|كود|عدد|حصو|هدي[ةه]|بروه|كتالوج|شحن|موقف|تاريخ)/i.test(
        line
      );
    if (!result.customerName && !isInstructionOrNote && /^[ء-ي\s]{4,35}$/.test(line)) {
      result.customerName = line.trim();
      continue;
    }

    const fallbackNote = line.replace(/^[-\s]+/, '').trim();
    if (fallbackNote) {
      result.notes.push(fallbackNote);
    }
  }

  if (result.shopName && result.customerName) {
    result.fullCustomerName = `${result.customerName} - ${result.shopName}`;
  } else {
    result.fullCustomerName = result.customerName || result.shopName || '';
  }

  return result;
}

export function parsePart2(text: string): ParsedOrderPart2 {
  const result: ParsedOrderPart2 = {
    rawPart2: text || '',
    collectionAmount: 0,
    phone: '',
  };

  const norm = normalizeArabicDigits(text || '').replace(/,/g, '');

  const collectionMatch = norm.match(/(?:ال)?تحصيل[ :\-\t/]*([0-9]+(?:\.[0-9]+)?)/);
  if (collectionMatch && !/^01[0125]\d{8}$/.test(collectionMatch[1])) {
    result.collectionAmount = parseFloat(collectionMatch[1]);
  }

  if (!result.collectionAmount) {
    const lines = norm
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of lines) {
      if (/^01[0125]\d{8}$/.test(line)) continue;
      const numOnly = line.match(/^([0-9]+(?:\.[0-9]+)?)\s*(?:ج|جنيه|ج\.م)?$/);
      if (numOnly && !/^01[0125]\d{8}$/.test(numOnly[1])) {
        const val = parseFloat(numOnly[1]);
        if (val > 0 && val < 1_000_000) {
          result.collectionAmount = val;
          break;
        }
      }
    }
  }

  const phoneMatch = norm.match(/\b(01[0125]\d{8})\b/);
  if (phoneMatch) {
    result.phone = phoneMatch[1];
  }

  return result;
}

export function parseOrder(part1Text: string, part2Text = ''): ParsedOrder {
  const p1 = parsePart1(part1Text || '');
  const p2 = parsePart2(part2Text || '');

  if (!p2.phone) {
    const normP1 = normalizeArabicDigits(part1Text || '');
    const phoneInP1 = normP1.match(/\b(01[0125]\d{8})\b/);
    if (phoneInP1) p2.phone = phoneInP1[1];
  }

  if (!p2.collectionAmount) {
    const normP1 = normalizeArabicDigits(part1Text || '').replace(/,/g, '');
    const colInP1 = normP1.match(/(?:ال)?تحصيل[ :\-\t/]*([0-9]+(?:\.[0-9]+)?)/);
    if (colInP1 && !/^01[0125]\d{8}$/.test(colInP1[1])) {
      p2.collectionAmount = parseFloat(colInP1[1]);
    }
  }

  return {
    ...p1,
    ...p2,
    customerName: p1.fullCustomerName || p1.customerName || p1.shopName || '',
    isComplete: Boolean((p1.customerName || p1.shopName) && (p2.phone || p2.collectionAmount > 0)),
  };
}
