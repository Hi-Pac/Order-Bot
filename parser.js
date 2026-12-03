/**
 * Order Parser for WhatsApp Messages
 * Designed specifically for construction / paint / chemical supply orders.
 */

function cleanText(text) {
  if (!text) return '';
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

/**
 * Checks if a message looks like the first part of an order (items, address, customer)
 */
function isOrderPart1(text) {
  if (!text) return false;
  const t = text.toLowerCase();
  const hasItemOrWeight = (
    t.includes('كود') ||
    t.includes('شكار') ||
    t.includes('بستل') ||
    t.includes('جردل') ||
    t.includes('وزن') ||
    t.includes('حصو') ||
    t.includes('عدد')
  );
  const hasContext = (
    t.includes('العنوان') ||
    t.includes('عنوان') ||
    t.includes('ا/') ||
    t.includes('أ/') ||
    t.includes('م/') ||
    t.includes('د/') ||
    t.includes('محل') ||
    t.includes('معرض') ||
    t.includes('بتاريخ') ||
    t.includes('شحن')
  );
  return hasItemOrWeight && hasContext;
}

/**
 * Checks if a message looks like the second part of an order (collection & phone)
 */
function isOrderPart2(text) {
  if (!text) return false;
  const hasCollection = /التحصيل\s*[:/]?\s*[\d,.]+/i.test(text);
  const hasPhone = /(01[0125]\d{8})/i.test(text);
  return hasCollection || (hasPhone && text.length < 100);
}

/**
 * Parses details from Part 1 text
 */
function parsePart1(text) {
  const result = {
    rawPart1: text,
    items: [],
    weight: '',
    texture: '',
    orderDate: '', // Target execution date mentioned in text
    address: '',
    customerName: '',
    shopName: '',
    notes: [],
    gifts: [],
    shippingNotes: [],
  };

  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);

  for (const line of lines) {
    // 1. Date: e.g. "ت بتاريخ/9/11/2026" or "بتاريخ/ 9/11/2026"
    const dateMatch = line.match(/(?:ت\s*)?بتاريخ\s*[:/]?\s*([0-9]{1,2}[/-][0-9]{1,2}[/-][0-9]{2,4})/);
    if (dateMatch) {
      result.orderDate = dateMatch[1];
      continue;
    }

    // 2. Address: e.g. "العنوان/ سبرباي - بجوار موقف سبرباي الجديد" or "العنوان/بور سعيد - شارع..."
    const addressMatch = line.match(/العنوان\s*[:/]\s*(.+)/);
    if (addressMatch) {
      result.address = addressMatch[1].trim();
      continue;
    }

    // 3. Shop / Store / Company name: e.g. "محل ابو سيف" or "معرض النور" or "شركة ..."
    const shopMatch = line.match(/^(?:محل|معرض|مؤسسة|مؤسسه|شركة|شركه|مخزن|توكيل)\s+([^\n]+)/);
    if (shopMatch) {
      result.shopName = line.trim();
      continue;
    }

    // 4. Customer / Contact name: e.g. "م/حسن سيف", "ا/ احمد سمير", "الحاج/عبد الباري", "د/ ...", "باشمهندس ..."
    const nameMatch = line.match(/^(?:ا|أ|م|د|ك|السيد|الاستاذ|الأستاذ|المهندس|الباشمهندس|المقاول|المعلم|الاسطى|الأسطى|العميل|الحاج|الحاجة|الحاجه|حاج|الشيخ|عم)\s*[/:]\s*(.+)/);
    if (nameMatch) {
      result.customerName = line.trim(); // Keep prefix (e.g. "م/ حسن سيف" or "الحاج/عبد الباري") for clarity and respect
      continue;
    }

    // 4b. Title + space without slash (e.g. "الحاج عبد الباري", "⬅️صنايعي بالشرقيه (المعلم محمد)")
    const strippedNameCandidate = line.replace(/^[◀️⬅️➡️▶️📌⚠️•\-\s]+/, '').trim();
    if (!result.customerName && /^(?:الحاج|الحاجة|الحاجه|الشيخ|المعلم|الاسطى|الأسطى|صنايعي|صنايعى)\s+/.test(strippedNameCandidate) && !/كود|عدد|وزن/.test(strippedNameCandidate)) {
      result.customerName = strippedNameCandidate;
      continue;
    }

    // 5. Weight: e.g. "وزن الشكارة 16ك", "وزن الشيكارة 16ك", "وزن البستله 16ك"
    const weightMatch = line.match(/وزن\s*(?:الشي?كار[ةه]|البستل[ةه]|البرميل|الجردل|العلب[ةه])\s*[:/]?\s*([^\n]+)/);
    if (weightMatch) {
      result.weight = weightMatch[1].trim();
      continue;
    }

    // 6. Texture / Haswa: e.g. "حصوة الكتالوج"
    if (line.includes('حصوة') || line.includes('حصوه')) {
      result.texture = line.replace(/^[-\s]+/, '').trim();
      continue;
    }

    // 7. Arrow icons / Special bullets: e.g. ◀️ or ⬅️ or ➡️ or ▶️ or 📌
    const isItemCandidate = line.includes('عدد') || (line.includes('كود') && /\d/.test(line));
    const isArrowLine = /[◀️⬅️➡️▶️📌⚠️•\-]/.test(line[0]) && !isItemCandidate;
    if (isArrowLine || line.includes('هديه') || line.includes('هدية') || line.includes('بروه') || (line.includes('كتالوج') && !line.includes('حصو')) || line.includes('شحن')) {
      const cleanLine = line.replace(/^[◀️⬅️➡️▶️📌⚠️•\-\s]+/, '').trim();

      if (cleanLine.includes('هديه') || cleanLine.includes('هدية') || cleanLine.includes('بروه') || cleanLine.includes('كتالوج')) {
        result.gifts.push(cleanLine);
        continue;
      }

      if (cleanLine.includes('شحن') || cleanLine.includes('موقف') || cleanLine.includes('توصيل')) {
        result.shippingNotes.push(cleanLine);
        continue;
      }

      result.notes.push(cleanLine);
      continue;
    }

    // 8. Items / Quantity:
    // e.g. "عدد 75 ش كود G36", "عدد 1 ب كود 5107", "عدد 2 جردل كود...", "10 شكارة كود..."
        const cleanItemLine = line.replace(/^[◀️⬅️➡️▶️📌⚠️•\-\s]+/, '').trim();
    const itemMatch = cleanItemLine.match(/(?:-\s*)?عدد\s*(\d+)\s*(?:[^\n]*?)\s*(كود\s*[\w\d]+|[^\n]+)?/i);
    if (itemMatch && (cleanItemLine.includes('كود') || cleanItemLine.includes('ب') || cleanItemLine.includes('ش') || cleanItemLine.includes('عدد'))) {
      result.items.push({
        quantity: parseInt(itemMatch[1], 10),
        description: cleanItemLine.replace(/^(?:-\s*)?عدد\s*\d+\s*/, '').trim(),
        raw: cleanItemLine
      });
      continue;
    }

    if (cleanItemLine.includes('كود') && /\d/.test(cleanItemLine)) {
      result.items.push({
        quantity: 1,
        description: cleanItemLine,
        raw: cleanItemLine
      });
      continue;
    }

    // 9. If not matched above, check if it's a person's name without prefix (e.g. 2-4 words arabic text)
    // Exclude any instruction, delivery day, note, or item keywords so notes never become customerName!
    const isInstructionOrNote = /(?:برجاء|يرجى|يرجي|خروج|تخرج|يخرج|للاهمي[ةه]|للأهمي[ةه]|القصو[ىي]|ضرور[ىي]|ملاحظ|ملحوظ|توصيل|استعجال|الاتصال|التواصل|الفرع|التحصيل|السبت|الاحد|الأحد|الاثنين|الاتنين|الثلاثاء|التلات|الاربعاء|الأربعاء|الخميس|الجمعه|الجمعة|وزن|شي?كار|بستل|برميل|جردل|كود|عدد|حصو|هدي[ةه]|بروه|كتالوج|شحن|موقف|تاريخ)/i.test(line);
    if (!result.customerName && !isInstructionOrNote && /^[ء-ي\s]{4,35}$/.test(line)) {
      result.customerName = line.trim();
      continue;
    }

    // 10. Otherwise treat as notes / instructions
    const cleanLine = line.replace(/^[-\s]+/, '').trim();
    if (cleanLine) {
      result.notes.push(cleanLine);
    }
  }

  // Combine Shop Name with Customer Name if both exist
  if (result.shopName && result.customerName) {
    result.fullCustomerName = `${result.customerName} - ${result.shopName}`;
  } else {
    result.fullCustomerName = result.customerName || result.shopName || '';
  }

  return result;
}

/**
 * Parses details from Part 2 text
 */
function parsePart2(text) {
  const result = {
    rawPart2: text,
    collectionAmount: 0,
    phone: '',
  };

  // Normalize Arabic-Indic digits first so "١٦٨٥" and "1,685" both parse cleanly
  const norm = (text || '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/,/g, '');

  // Collection amount: same-line "التحصيل 1115" or "تحصيل 1685" (never cross newline into a phone number!)
  const collectionMatch = norm.match(/(?:ال)?تحصيل[ :\-\t/]*([0-9]+(?:\.[0-9]+)?)/);
  if (collectionMatch && !/^01[0125]\d{8}$/.test(collectionMatch[1])) {
    result.collectionAmount = parseFloat(collectionMatch[1]);
  }

  // Fallback: standalone number line (e.g. "990\n01279927418")
  if (!result.collectionAmount) {
    const lines = norm.split('\n').map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (/^01[0125]\d{8}$/.test(line)) continue;
      const numOnly = line.match(/^([0-9]+(?:\.[0-9]+)?)\s*(?:ج|جنيه|ج\.م)?$/);
      if (numOnly && !/^01[0125]\d{8}$/.test(numOnly[1])) {
        const val = parseFloat(numOnly[1]);
        if (val > 0 && val < 1000000) {
          result.collectionAmount = val;
          break;
        }
      }
    }
  }

  // Egyptian phone number: 01xxxxxxxxx
  const phoneMatch = norm.match(/\b(01[0125]\d{8})\b/);
  if (phoneMatch) {
    result.phone = phoneMatch[1];
  }

  return result;
}

/**
 * Parses full message or combines part1 and part2
 */
function parseOrder(part1Text, part2Text = '') {
  const p1 = parsePart1(part1Text || '');
  const p2 = parsePart2(part2Text || '');

  // If phone or collection was inside part 1
  if (!p2.phone) {
    const phoneInP1 = (part1Text || '').match(/\b(01[0125]\d{8})\b/);
    if (phoneInP1) p2.phone = phoneInP1[1];
  }
  if (!p2.collectionAmount) {
    const normP1 = (part1Text || '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/,/g, '');
    const colInP1 = normP1.match(/(?:ال)?تحصيل[ :\-\t/]*([0-9]+(?:\.[0-9]+)?)/);
    if (colInP1 && !/^01[0125]\d{8}$/.test(colInP1[1])) p2.collectionAmount = parseFloat(colInP1[1]);
  }

  return {
    ...p1,
    customerName: p1.fullCustomerName || p1.customerName || p1.shopName || '',
    ...p2,
    isComplete: Boolean((p1.customerName || p1.shopName) && (p2.phone || p2.collectionAmount > 0)),
  };
}

module.exports = {
  cleanText,
  isOrderPart1,
  isOrderPart2,
  parsePart1,
  parsePart2,
  parseOrder,
};
