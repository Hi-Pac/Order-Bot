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
  | { type: 'multi'; amount?: number; phone?: string }
  | { type: 'address'; value: string }
  | { type: 'customer'; value: string }
  | { type: 'items'; rawPart1: string }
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
  const norm = normalizeArabicDigits(cleanText(body))
    .replace(/^[\u2B05\u25C0\uFE0F⬅◀•\-*📌✏️🚫\s]+/gu, '')
    .trim();
  if (!norm) return null;

  if (/^(?:إلغاء|الغاء|لاغي|لاغى|ملغي|ملغى)(?:\s*(?:الطلب|الطلبية|الطلبيه|الاوردر|الأوردر))?$/i.test(norm)) {
    return { type: 'cancel' };
  }

  // Must start with an explicit edit keyword (تعديل / تغيير / تحديث) — note: JS \b does not work on Arabic!
  if (!/^(?:تعديل|تغيير|تحديث)(?:\s|[:/\-\n]|$)/i.test(norm)) return null;

  const rest = norm.replace(/^(?:تعديل|تغيير|تحديث)\s*[:/\-\n]*\s*/i, '').trim();
  if (!rest) return null;

  // Full/partial items replacement via Reply (e.g. "تعديل\nعدد 10 ش كود G85...")
  if (/(?:عدد\s*\d+|شكار|شيكار|بستل|جالون|جردل|كود\s*[A-Za-z0-9])/i.test(rest)) {
    return { type: 'items', rawPart1: rest };
  }

  // Address edit via Reply ("تعديل العنوان طنطا...")
  const addrMatch = rest.match(/^(?:العنوان|عنوان)\s*[:/\-\s]+(.+)/i);
  if (addrMatch && addrMatch[1].trim().length >= 3) {
    return { type: 'address', value: addrMatch[1].trim() };
  }

  // Customer name edit via Reply ("تعديل العميل أحمد علي")
  const custMatch = rest.match(/^(?:العميل|اسم\s*العميل|الاسم)\s*[:/\-\s]+(.+)/i);
  if (custMatch && custMatch[1].trim().length >= 2) {
    return { type: 'customer', value: custMatch[1].trim() };
  }

  const phoneMatch = rest.match(/(01[0125]\d{8})/);
  const phone = phoneMatch ? phoneMatch[1] : '';
  const withoutPhone = phone ? rest.replace(phone, ' ') : rest;

  const amtMatch =
    withoutPhone.match(/(?:التحصيل|المبلغ|المطلوب|تحصيل)\s*[:/\-\s]*(\d+(?:\.\d+)?)/i) ||
    withoutPhone.match(/(?:^|\n)\s*(\d+(?:\.\d+)?)\s*(?:ج|جنيه|ج\.م)?(?:\s|$)/);
  const amount = amtMatch ? parseFloat(amtMatch[1]) : 0;

  if (amount > 0 && phone) {
    return { type: 'multi', amount, phone };
  }
  if (amount > 0 && !/^01[0125]\d{8}$/.test(String(amount))) {
    return { type: 'amount', value: amount };
  }
  if (phone) {
    return { type: 'phone', value: phone };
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
      /^(?:ا|أ|م|د|ك|السيد|الاستاذ|الأستاذ|استاذ|أستاذ|المهندس|الباشمهندس|المقاول|المعلم|الاسطى|الأسطى|العميل|الحاج|الحاجة|الحاجه|حاج|الشيخ|عم|اللواء|لواء|العميد|عميد|العقيد|عقيد|المقدم|مقدم|الرائد|رائد|النقيب|نقيب|المستشار|مستشار|كابتن|دكتور)\s*[/:]\s*(.+)/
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

    const weightMatch = normLine.match(
      /وزن\s*(الشي?كار[ةه]|البستل[ةه]|الجالون|البرميل|الجردل|العلب[ةه]|الكرتون[ةه])\s*[:/]?\s*([^\n]+)/
    );
    if (weightMatch) {
      const targetUnitLabel = weightMatch[1];
      const wVal = weightMatch[2].trim();
      if (!result.weight || /شي?كار/.test(targetUnitLabel)) {
        result.weight = wVal;
      }
      const targetUnit: OrderItem['unitType'] | null = /شي?كار/.test(targetUnitLabel)
        ? 'bag'
        : /بستل|جردل|برميل/.test(targetUnitLabel)
          ? 'bucket'
          : /جالون/.test(targetUnitLabel)
            ? 'gallon'
            : /كرتون/.test(targetUnitLabel)
              ? 'carton'
              : null;
      // Attach weight to all preceding items of matching unit (or unset unit) that don't have a weight yet
      for (let idx = result.items.length - 1; idx >= 0; idx--) {
        const it = result.items[idx];
        if (it.weight) break;
        if (!targetUnit || !it.unitType || it.unitType === targetUnit) {
          it.weight = wVal;
        }
      }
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
    const itemMatch = cleanItemLine.match(/(?:-\s*)?عدد\s*(\d+)\s*(?:[^\n]*?)\s*(كود\s*[\w\d-]+|[^\n]+)?/i);
    if (
      itemMatch &&
      (cleanItemLine.includes('كود') ||
        cleanItemLine.includes('ب') ||
        cleanItemLine.includes('ش') ||
        cleanItemLine.includes('ج') ||
        cleanItemLine.includes('عدد'))
    ) {
      const desc = cleanItemLine.replace(/^(?:-\s*)?عدد\s*\d+\s*/, '').trim();
      const unitType: OrderItem['unitType'] = /^(?:ش(?:\s|$)|شي?كار)/.test(desc)
        ? 'bag'
        : /^(?:ب(?:\s|$)|بستل|جردل)/.test(desc)
          ? 'bucket'
          : /^(?:ج(?:\s|$)|جالون)/.test(desc)
            ? 'gallon'
            : /جامبو/.test(desc)
              ? 'jumbo'
              : /كرتون/.test(desc)
                ? 'carton'
                : /كيلو|كجم/.test(desc)
                  ? 'kg'
                  : /بروه|بروة|رول|فرش/.test(desc)
                    ? 'piece'
                    : undefined;
      const inlineWeight = desc.match(/(\d+\s*ك(?:جم|يلو)?)/i)?.[1];
      result.items.push({
        quantity: parseInt(itemMatch[1], 10),
        description: desc,
        raw: cleanItemLine,
        ...(unitType ? { unitType } : {}),
        ...(inlineWeight ? { weight: inlineWeight } : {}),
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
      /(?:برجاء|يرجى|يرجي|خروج|تخرج|يخرج|للاهمي[ةه]|للأهمي[ةه]|القصو[ىي]|ضرور[ىي]|ملاحظ|ملحوظ|توصيل|استعجال|الاتصال|التواصل|الفرع|التحصيل|بدون\s*تحصيل|خالص|السبت|الاحد|الأحد|الاثنين|الاتنين|الثلاثاء|التلات|الاربعاء|الأربعاء|الخميس|الجمعه|الجمعة|وزن|شي?كار|بستل|برميل|جردل|جالون|كود|عدد|حصو|خلط[ةه]|عادي[ةه]|مخصوص|سوبر|اكريليك|هدي[ةه]|بروه|كتالوج|شحن|موقف|تاريخ|التعريف[ىي]|مدرس[ةه]|مسجد|كنيس[ةه]|جامع|معهد|بجوار|شارع|قري[ةه]|عزب[ةه]|مركز|محافظ[ةه])/i.test(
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

/**
 * Extracts an inline cash/office deposit amount mentioned inside an order's Part 1 or Part 2 text.
 * Supports natural Arabic phrasings like:
 * - "عربون نقدي 1000" / "عربون كاش 1000" / "عربون 1000 نقدي"
 * - "مدفوع 1000 نقدي" / "مدفوع كاش 1000" / "دافع 1000 بالمكتب"
 * - "1000 نقدي بالمكتب" / "+ 1000 كاش" / "بعد خصم 1000 نقدي"
 */
export function extractCashDepositFromText(text: string): number {
  if (!text) return 0;
  const norm = normalizeArabicDigits(text).replace(/,/g, '');
  // Strip Egyptian phone numbers first so a phone can never be misread as an amount
  const cleaned = norm.replace(/01[0125]\d{8}/g, ' ');

  const patterns: RegExp[] = [
    /(?:عربون|مدفوع|دافع|دفع|مقدم|خصم\s*عربون|تم\s*دفع)\s*(?:نقد[يى]|كاش|بالمكتب|في\s*المكتب|فى\s*المكتب)?\s*[:/\-\s]*(\d+(?:\.\d+)?)\s*(?:ج|جنيه|ج\.م)?\s*(?:نقد[يى]|كاش|بالمكتب|في\s*المكتب|فى\s*المكتب)?/i,
    /(\d+(?:\.\d+)?)\s*(?:ج|جنيه|ج\.م)?\s*(?:عربون\s*)?(?:نقد[يى]|كاش)(?:\s*(?:بالمكتب|في\s*المكتب|فى\s*المكتب))?/i,
    /(?:نقد[يى]|كاش)\s*(?:بالمكتب|في\s*المكتب|فى\s*المكتب)?\s*[:/\-\s]*(\d+(?:\.\d+)?)/i,
  ];

  for (const rx of patterns) {
    const m = cleaned.match(rx);
    if (m && m[1]) {
      const val = parseFloat(m[1]);
      if (val >= 50 && val < 1_000_000) {
        return val;
      }
    }
  }
  return 0;
}

export function parsePart2(text: string): ParsedOrderPart2 {
  const result: ParsedOrderPart2 = {
    rawPart2: text || '',
    collectionAmount: 0,
    phone: '',
  };

  const norm = normalizeArabicDigits(text || '').replace(/,/g, '');

  const collectionMatch =
    norm.match(/(?:ال)?تحصيل[ :\-\t/]*([0-9]+(?:\.[0-9]+)?)/) ||
    norm.match(/(?:ال)?(?:باقي|باقى|متبقي|متبقى)[ :\-\t/]*([0-9]+(?:\.[0-9]+)?)/);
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
