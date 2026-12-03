/**
 * Transfers Parser for WhatsApp Messages
 * Parses payments from "تحويلات وسط الدلتا"
 */

// Convert Eastern Arabic numerals (٠١٢٣٤٥٦٧٨٩) to Western (0123456789)
function normalizeArabicDigits(str) {
  if (!str) return '';
  const arabicDigits = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];
  return str.replace(/[٠-٩]/g, d => arabicDigits.indexOf(d).toString());
}

function cleanText(text) {
  if (!text) return '';
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

/**
 * Checks if a message looks like a transfer / payment report
 */
function isTransferMessage(text) {
  if (!text) return false;
  const t = text.toLowerCase();
  const hasPaymentKeyword = (
    t.includes('فودافون') ||
    t.includes('انستا') ||
    t.includes('انستاباي') ||
    t.includes('كاش') ||
    t.includes('تحصيل') ||
    t.includes('عربون') ||
    t.includes('مديونية') ||
    t.includes('مديونيه') ||
    t.includes('تحويل') ||
    t.includes('بنك') ||
    t.includes('ابو العز') ||
    t.includes('عادل')
  );

  // Must have a number (amount)
  const norm = normalizeArabicDigits(text);
  const hasDigits = /\d{3,}/.test(norm);

  return hasPaymentKeyword && hasDigits;
}

/**
 * Parses transfer details
 * Format typically:
 * Line 1: Customer Name (م/بلال, رضا غنام, محمد حسن قنديل, يوسف ابوخضره)
 * Line 2: Amount (21360, 2935, 3000 ج, ٤٦٠٠)
 * Line 3: Method & Recipient (فودافون ا محمد ابو العز, انستاباي أ محمد عادل)
 * Line 4: Purpose (تحصيل طلبيه استلمت اليوم, عربون, تسديد مديونية, تحصيل طلبيه لم تخرج)
 */
function parseTransfer(text) {
  const normText = normalizeArabicDigits(cleanText(text));
  const rawLines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const normLines = normText.split('\n').map(l => l.trim()).filter(Boolean);

  const result = {
    customerName: '',
    amount: 0,
    method: 'أخرى', // فودافون كاش, انستاباي, بنك, نقدي
    recipient: '',  // e.g. أ/ محمد ابو العز, أ/ محمد عادل
    purpose: '',    // تحصيل طلبية, عربون, تسديد مديونية, إلخ
    rawText: text,
    notes: []
  };

  if (rawLines.length === 0) return result;

  // 1. Line 1: Usually Customer Name
  result.customerName = rawLines[0].replace(/^<image omitted>\s*/i, '').replace(/^[-–*•\s]+/, '').trim();

  // 2. Extract Amount from any line containing 3+ digits
  for (const line of normLines) {
    const amtMatch = line.match(/(?:مبلغ\s*[:/]?\s*)?([0-9]+(?:\.[0-9]+)?)\s*(?:ج|جنيه|ج\.م)?/);
    if (amtMatch && !result.amount) {
      const val = parseFloat(amtMatch[1]);
      // Avoid phone numbers
      if (val >= 50 && val < 10000000 && !/^01[0125]\d{8}$/.test(amtMatch[1])) {
        result.amount = val;
        break;
      }
    }
  }

  // 3. Extract Payment Method & Recipient Account according to branch business rules
  // IMPORTANT: Exclude Line 1 (Customer Name) so customer names like "عادل فتوح" never falsely match recipient "محمد عادل"!
  const detailsLines = normLines.slice(1).join('\n').toLowerCase();
  const allText = normText.toLowerCase();
  const isBank = (detailsLines.includes('بنكي') || detailsLines.includes('بنك') || detailsLines.includes('حساب'));
  const isAbuElEzz = (detailsLines.includes('ابو العز') || detailsLines.includes('أبو العز') || detailsLines.includes('ابوالعز') || detailsLines.includes('أبوالعز') || detailsLines.includes('01099009123'));
  const isAdel = (detailsLines.includes('محمد عادل') || detailsLines.includes('عادل') || detailsLines.includes('01007700721') || detailsLines.includes('01019800238'));
  const isInsta = (detailsLines.includes('انستا') || detailsLines.includes('انستاباي') || detailsLines.includes('instapay') || detailsLines.includes('إنستاباي'));
  const isFactory = (detailsLines.includes('المصنع') || detailsLines.includes('مصنع') || allText.includes('الى المصنع') || allText.includes('للمصنع') || result.amount === 55000);

  if (isBank) {
    result.method = 'تحويل بنكي';
    result.recipient = 'المصنع (حساب بنكي مباشر)';
    result.channel = 'حساب بنكي للمصنع';
    result.accountType = 'مصنع';
  } else if (isFactory) {
    result.method = 'فودافون كاش';
    result.recipient = 'المصنع';
    result.channel = 'محفظة كاش للمصنع';
    result.accountType = 'مصنع';
    result.purpose = 'تحويل للمصنع';
    if (result.amount === 55000 || result.customerName.includes('مبلغ') || result.customerName.includes('التحويل')) {
      result.customerName = 'أ/ محمد أبو العز';
    }
  } else if (isAdel) {
    result.recipient = 'أ/ محمد عادل';
    result.accountType = 'فرع';
    if (isInsta) {
      result.method = 'إنستاباي';
      result.channel = 'إنستاباي (01007700721)';
    } else {
      result.method = 'فودافون كاش';
      result.channel = 'محفظة كاش (01007700721 / 01019800238)';
    }
  } else if (isAbuElEzz) {
    result.recipient = 'أ/ محمد أبو العز';
    result.accountType = 'فرع';
    if (isInsta) {
      result.method = 'إنستاباي';
      result.channel = 'إنستاباي (01099009123)';
    } else {
      result.method = 'فودافون كاش';
      result.channel = 'محفظة كاش (01099009123)';
    }
  } else {
    // Default according to branch rule: Office Wallet Direct
    result.recipient = 'محفظة المكتب (فرع وسط الدلتا)';
    result.accountType = 'محفظة_المكتب';
    result.method = 'فودافون كاش';
    result.channel = 'محفظة كاش المكتب (01015013929 / 01010632760)';
  }

  // 4. Extract Purpose
  for (const line of rawLines) {
    const l = line.toLowerCase();
    if (l.includes('استلمت اليوم') || l.includes('تحصيل طلبيه استلمت') || l.includes('استلمت')) {
      result.purpose = 'تحصيل طلبية استلمت اليوم';
    } else if (l.includes('لم تخرج') || l.includes('تحصيل طلبيه لم تخرج')) {
      result.purpose = 'تحصيل طلبية لم تخرج بعد';
    } else if (l.includes('عربون') || l.includes('مقدم')) {
      result.purpose = 'عربون حجز طلبية';
    } else if (l.includes('مديونية') || l.includes('مديونيه') || l.includes('تسديد')) {
      result.purpose = 'تسديد مديونية سابقة';
    } else if (l.includes('دفعة') || l.includes('دفعه') || l.includes('تحصيل')) {
      result.purpose = line;
    }
  }

  if (!result.purpose && rawLines.length >= 4) {
    result.purpose = rawLines[rawLines.length - 1];
  }

  return result;
}

/**
 * Parses the structured template:
 * جهة الاستلام / المكتب أو المصنع
 * الراسل / اسم العميل أو الشخص
 * طريقة الدفع / محفظة أو انستا أو بنكي أو نقدي
 * المبلغ / الرقم
 * المستلم / محفظة 1 أو محفظة 2 أو أ محمد عادل أو أ محمد ابوالعز
 * ملاحظات / البيان
 */
function parseStructuredTransfer(text) {
  if (!text) return null;
  const norm = normalizeArabicDigits(cleanText(text));
  const lines = norm.split('\n').map(l => l.trim()).filter(Boolean);

  const getVal = (regex) => {
    for (const l of lines) {
      const m = l.match(regex);
      if (m && m[1]) return m[1].trim();
    }
    return '';
  };

  const destination = getVal(/(?:جهة\s*الاستلام|جهه\s*الاستلام|الجهة|الجهه)\s*[:/=\-]\s*(.+)/i);
  const sender = getVal(/(?:الراسل|العميل|المحول|المرسل)\s*[:/=\-]\s*(.+)/i);
  const methodRaw = getVal(/(?:طريقة\s*الدفع|طريقه\s*الدفع|وسيلة\s*الدفع|طريقة\s*التحويل)\s*[:/=\-]\s*(.+)/i);
  const amountStr = getVal(/(?:المبلغ|المبلغ\s*المدفوع|القيمة|مبلغ)\s*[:/=\-]\s*([0-9,.]+)/i);
  const recipientRaw = getVal(/(?:المستلم|الحساب\s*المستلم|المستفيد|إلى|الي)\s*[:/=\-]\s*(.+)/i);
  const notes = getVal(/(?:ملاحظات|ملاحظه|ملاحظة|البيان|الغرض|التفاصيل)\s*[:/=\-]\s*(.+)/i);

  let amount = 0;
  if (amountStr) {
    amount = parseFloat(amountStr.replace(/,/g, ''));
  }

  const isStructured = Boolean(destination || sender || recipientRaw || (methodRaw && amountStr));
  if (!isStructured) return null;

  let method = 'فودافون كاش';
  const mLower = (methodRaw || '').toLowerCase();
  if (mLower.includes('انستا') || mLower.includes('انستاباي') || mLower.includes('instapay') || mLower.includes('إنستاباي')) {
    method = 'إنستاباي';
  } else if (mLower.includes('بنك') || mLower.includes('بنكي')) {
    method = 'تحويل بنكي';
  } else if (mLower.includes('نقدي') || mLower.includes('كاش')) {
    method = 'نقدي (كاش)';
  } else if (mLower.includes('شيك')) {
    method = 'شيك';
  }

  const rLower = (recipientRaw || '').toLowerCase();
  const dLower = (destination || '').toLowerCase();

  let recipient = 'محفظة المكتب (فرع وسط الدلتا)';
  let channel = 'محفظة كاش المكتب (01015013929 / 01010632760)';
  let accountType = 'محفظة_المكتب';
  let isOutflow = false;
  let outflowType = '';

  if (rLower.includes('محفظة 1') || rLower.includes('محفظه 1') || rLower.includes('01015013929')) {
    recipient = 'محفظة المكتب - خط 1 (01015013929)';
    channel = 'محفظة كاش المكتب - خط 1 (01015013929)';
    accountType = 'محفظة_المكتب';
  } else if (rLower.includes('محفظة 2') || rLower.includes('محفظه 2') || rLower.includes('01010632760')) {
    recipient = 'محفظة المكتب - خط 2 (01010632760)';
    channel = 'محفظة كاش المكتب - خط 2 (01010632760)';
    accountType = 'محفظة_المكتب';
  } else if (rLower.includes('محمد عادل') || rLower.includes('عادل') || rLower.includes('01007700721') || rLower.includes('01019800238')) {
    recipient = 'أ/ محمد عادل';
    accountType = 'محمد_عادل';
    channel = method.includes('إنستا') ? 'حساب إنستاباي أ/ محمد عادل (01007700721)' : 'محفظة كاش (01007700721 / 01019800238)';
  } else if (rLower.includes('ابو العز') || rLower.includes('أبو العز') || rLower.includes('01099009123')) {
    recipient = 'أ/ محمد أبو العز';
    accountType = 'محمد_ابوالعز';
    channel = method.includes('إنستا') ? 'حساب إنستاباي أ/ محمد أبو العز (01099009123)' : 'محفظة كاش (01099009123)';
  } else if (dLower.includes('المصنع') || rLower.includes('المصنع')) {
    if (method === 'تحويل بنكي' || mLower.includes('بنك')) {
      recipient = 'المصنع (حساب بنكي مباشر)';
      channel = 'حساب بنكي للمصنع';
      accountType = 'مصنع';
    } else {
      isOutflow = true;
      outflowType = 'تحويل فودافون كاش للمصنع';
      recipient = 'المصنع';
    }
  } else if (rLower.includes('سائق') || rLower.includes('سواق') || rLower.includes('مندوب') || (notes && notes.includes('اكرام'))) {
    isOutflow = true;
    outflowType = 'إكرامية سائق / مندوب';
    recipient = recipientRaw || 'سائق نقل';
  } else if (dLower.includes('المكتب') && method === 'نقدي (كاش)' && notes.includes('نقدي المكتب')) {
    isOutflow = true;
    outflowType = 'سحب كاش لخزينة المكتب (نقدي المكتب)';
    recipient = 'خزينة المكتب';
  }

  const missing = [];
  if (!sender) missing.push('الراسل');
  if (!amount || amount <= 0) missing.push('المبلغ');
  if (!recipientRaw && !destination) missing.push('المستلم أو جهة الاستلام');

  return {
    isStructured: true,
    isValid: missing.length === 0,
    missing,
    isOutflow,
    outflowType,
    customerName: sender,
    sender,
    amount,
    method,
    recipient,
    channel,
    accountType,
    purpose: notes || 'تحصيل',
    notes: notes ? [notes] : [],
    rawText: text
  };
}

// =========================================================================
// STRICT UNIFIED 6-LINE PARSER (Labeled & Bare formats with Smart Routing)
// =========================================================================

const ALLOWED_METHODS_CONFIG = [
  { key: 'فودافون1', canonical: 'فودافون1', display: 'فودافون كاش', recipientLabel: 'فودافون 1', regex: /^(?:فودافون\s*1|فودافون1|فودافون\s*كاش\s*1|خط\s*1)$/i },
  { key: 'فودافون2', canonical: 'فودافون2', display: 'فودافون كاش', recipientLabel: 'فودافون 2', regex: /^(?:فودافون\s*2|فودافون2|فودافون\s*كاش\s*2|خط\s*2)$/i },
  { key: 'محفظة', canonical: 'محفظة', display: 'فودافون كاش', recipientLabel: 'محفظة كاش', regex: /^(?:محفظة|محفظه|كاش|محفظة\s*كاش|فودافون|فودافون\s*كاش)$/i },
  { key: 'انستاباي', canonical: 'انستاباي', display: 'إنستاباي', recipientLabel: 'إنستاباي', regex: /^(?:انستاباي|انستا\s*باي|انستا|إنستاباي|إنستا|instapay)$/i },
  { key: 'بنكي', canonical: 'بنكي', display: 'تحويل بنكي', recipientLabel: 'المصنع', regex: /^(?:بنكي|بنك|تحويل\s*بنكي|حساب\s*بنكي)$/i },
  { key: 'نقدي', canonical: 'نقدي', display: 'نقدي', recipientLabel: 'خزينة المكتب', regex: /^(?:نقدي|نقدى|يدوي|خزينة|خزينه)$/i },
  { key: 'شيك', canonical: 'شيك', display: 'شيك', recipientLabel: 'شيك مصرفي', regex: /^(?:شيك|شيكات|شيك\s*مصرفي)$/i }
];

function matchPaymentMethod(rawMethod) {
  if (!rawMethod) return null;
  const clean = rawMethod.trim().replace(/^[:/=\-\s]+/, '');
  for (const m of ALLOWED_METHODS_CONFIG) {
    if (m.regex.test(clean) || clean.toLowerCase() === m.key) {
      return m;
    }
  }
  for (const m of ALLOWED_METHODS_CONFIG) {
    if (clean.includes(m.key)) {
      return m;
    }
  }
  return null;
}

/**
 * Parses both Labeled and Bare 6-line transfer & outflow messages.
 * Schema:
 * 1. نوع الحركة / [وارد / صادر]
 * 2. الراسل /
 * 3. طريقة الدفع / [فودافون1 / فودافون2 / محفظة / انستاباي / بنكي / نقدي / شيك]
 * 4. المبلغ / (الترتيب مرن بين 3 و 4)
 * 5. المرسل إليه /
 * 6. البيان /
 */
function parseUnifiedTransfer(text) {
  if (!text) return { isValid: false, errors: ['الرسالة فارغة'], missing: ['كل البيانات'] };

  const norm = normalizeArabicDigits(cleanText(text));
  const lines = norm.split('\n').map(l => l.trim()).filter(Boolean);

  let typeRaw = '';
  let senderRaw = '';
  let methodRaw = '';
  let amountRaw = '';
  let recipientRaw = '';
  let statementRaw = '';

  // 1. Labeled Matching
  const matchedIndices = new Set();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const mType = line.match(/^(?:(?:نوع\s*الحركة|نوع\s*الحركه|الحركة|الحركه)\s*[:/=\-]\s*(.+)|(وارد|صادر|منصرف))$/i);
    if (mType) { typeRaw = (mType[1] || mType[2]).trim(); matchedIndices.add(i); continue; }

    const mSender = line.match(/^(?:الراسل|المرسل|المحول|العميل)\s*[:/=\-]\s*(.+)/i);
    if (mSender) { senderRaw = mSender[1].trim(); matchedIndices.add(i); continue; }

    const mMethod = line.match(/^(?:طريقة\s*الدفع|طريقه\s*الدفع|وسيلة\s*الدفع|طريقة\s*التحويل)\s*[:/=\-]\s*(.+)/i);
    if (mMethod) { methodRaw = mMethod[1].trim(); matchedIndices.add(i); continue; }

    const mAmount = line.match(/^(?:المبلغ|المبلغ\s*المدفوع|القيمة|مبلغ)\s*[:/=\-]\s*([0-9,.]+)/i);
    if (mAmount) { amountRaw = mAmount[1].trim(); matchedIndices.add(i); continue; }

    const mRecipient = line.match(/^(?:المرسل\s*إليه|المرسل\s*اليه|المستلم|جهة\s*الاستلام|جهه\s*الاستلام|المستفيد|إلى|الي)\s*[:/=\-]\s*(.+)/i);
    if (mRecipient) { recipientRaw = mRecipient[1].trim(); matchedIndices.add(i); continue; }

    const mNotes = line.match(/^(?:البيان|ملاحظات|ملاحظه|ملاحظة|الغرض|التفاصيل)\s*[:/=\-]\s*(.+)/i);
    if (mNotes) { statementRaw = mNotes[1].trim(); matchedIndices.add(i); continue; }
  }

  // 2. Positional / Bare Fallback
  const isBareMode = (!typeRaw && !methodRaw && !senderRaw && lines.length >= 4);

  if (isBareMode || (lines.length >= 4 && (!methodRaw || !amountRaw || !senderRaw || !recipientRaw))) {
    const unassigned = [];
    for (let i = 0; i < lines.length; i++) {
      if (matchedIndices.has(i)) continue;
      const l = lines[i];
      const cleaned = l.replace(/^[^:/=\-]{2,15}\s*[:/=\-]\s*/, '').trim();
      unassigned.push({ original: l, clean: cleaned, index: i });
    }

    // Step A: Movement Type
    if (!typeRaw && unassigned.length > 0) {
      const first = unassigned[0].clean.toLowerCase();
      if (first.includes('وارد') || first === 'وارد') {
        typeRaw = 'وارد';
        unassigned.shift();
      } else if (first.includes('صادر') || first === 'صادر' || first.includes('منصرف')) {
        typeRaw = 'صادر';
        unassigned.shift();
      }
    }

    // Step B: Smart Amount Finder (digits only or with currency)
    if (!amountRaw) {
      for (let i = 0; i < unassigned.length; i++) {
        const item = unassigned[i];
        const match = item.clean.match(/^([0-9]+(?:\.[0-9]+)?)\s*(?:ج|جنيه|ج\.م)?$/);
        if (match) {
          const val = parseFloat(match[1]);
          if (val > 0 && !/^01[0125]\d{8}$/.test(match[1])) {
            amountRaw = match[1];
            unassigned.splice(i, 1);
            break;
          }
        }
      }
    }

    // Step C: Payment Method Finder
    if (!methodRaw) {
      for (let i = 0; i < unassigned.length; i++) {
        const item = unassigned[i];
        const matched = matchPaymentMethod(item.clean);
        if (matched) {
          methodRaw = matched.key;
          unassigned.splice(i, 1);
          break;
        }
      }
    }

    // Step D: Remaining Positional: Sender -> Recipient -> Statement
    if (!senderRaw && unassigned.length > 0) {
      senderRaw = unassigned.shift().clean;
    }
    if (!recipientRaw && unassigned.length > 0) {
      recipientRaw = unassigned.shift().clean;
    }
    if (!statementRaw && unassigned.length > 0) {
      statementRaw = unassigned.map(u => u.clean).join(' - ');
    }
  }

  // 3. Validation
  const errors = [];
  const missing = [];

  let movementType = '';
  let isOutflow = false;
  const tLower = (typeRaw || '').toLowerCase();
  if (tLower.includes('وارد')) {
    movementType = 'وارد';
    isOutflow = false;
  } else if (tLower.includes('صادر') || tLower.includes('منصرف')) {
    movementType = 'صادر';
    isOutflow = true;
  } else {
    missing.push('نوع الحركة (وارد / صادر)');
    errors.push('نوع الحركة غير محدد: يجب تحديد "وارد" أو "صادر"');
  }

  if (!senderRaw || senderRaw.length < 2) {
    missing.push('الراسل');
    errors.push('الراسل غير محدد (اسم العميل أو الشخص)');
  }

  const matchedMethod = matchPaymentMethod(methodRaw);
  let methodKey = '';
  let methodDisplay = '';
  if (!matchedMethod) {
    missing.push('طريقة الدفع');
    if (methodRaw) {
      errors.push(`طريقة الدفع "${methodRaw}" غير معتمدة. الخيارات المتاحة: (فودافون1 / فودافون2 / محفظة / انستاباي / بنكي / نقدي / شيك)`);
    } else {
      errors.push('طريقة الدفع غير محددة. الخيارات: (فودافون1 / فودافون2 / محفظة / انستاباي / بنكي / نقدي / شيك)');
    }
  } else {
    methodKey = matchedMethod.canonical;
    methodDisplay = matchedMethod.display;
  }

  let amount = 0;
  if (!amountRaw) {
    missing.push('المبلغ');
    errors.push('المبلغ المالي غير موجود أو غير مقروء');
  } else {
    amount = parseFloat(amountRaw.replace(/,/g, ''));
    if (isNaN(amount) || amount <= 0) {
      missing.push('المبلغ');
      errors.push(`قيمة المبلغ "${amountRaw}" غير صحيحة`);
    }
  }

  if (!recipientRaw || recipientRaw.length < 2) {
    missing.push('المرسل إليه');
    errors.push('المرسل إليه غير محدد (المستلم)');
  }

  if (!statementRaw) {
    missing.push('البيان');
    errors.push('البيان / تفاصيل الحركة غير محددة');
  }

  // 4. Smart Routing
  let resolvedAccount = '';
  let resolvedChannel = '';
  let accountType = '';

  const recLower = (recipientRaw || '').toLowerCase();
  const sendLower = (senderRaw || '').toLowerCase();

  if (methodKey === 'فودافون1') {
    resolvedAccount = 'فودافون 1';
    resolvedChannel = 'فودافون كاش - خط 1';
    accountType = 'محفظة_المكتب_1';
  } else if (methodKey === 'فودافون2') {
    resolvedAccount = 'فودافون 2';
    resolvedChannel = 'فودافون كاش - خط 2';
    accountType = 'محفظة_المكتب_2';
  } else if (methodKey === 'بنكي') {
    resolvedAccount = 'المصنع';
    resolvedChannel = 'تحويل بنكي مباشر للمصنع';
    accountType = 'مصنع';
  } else {
    // When isOutflow is true, the funding channel is the sender/party who paid, while recipient is the factory.
    // When isOutflow is false, never match customer name (sendLower) against representative names like "عادل فتوح"!
    const routingTarget = isOutflow
      ? (sendLower + ' ' + recLower + ' ' + (statementRaw || '').toLowerCase())
      : (recLower || (statementRaw || '').toLowerCase());
    if (routingTarget.includes('ابو العز') || routingTarget.includes('أبو العز') || routingTarget.includes('01099009123')) {
      resolvedAccount = isOutflow ? 'المصنع' : 'أ/ محمد أبو العز';
      resolvedChannel = 'أ/ محمد أبو العز';
      accountType = 'محمد_ابوالعز';
    } else if (routingTarget.includes('محمد عادل') || (!isOutflow && recLower.includes('عادل')) || routingTarget.includes('01007700721') || routingTarget.includes('01019800238')) {
      resolvedAccount = isOutflow ? 'المصنع' : 'أ/ محمد عادل';
      resolvedChannel = 'أ/ محمد عادل';
      accountType = 'محمد_عادل';
    } else if (isOutflow) {
      resolvedAccount = recipientRaw || 'المصنع';
      resolvedChannel = 'محفظة كاش المكتب';
      accountType = 'محفظة_المكتب';
    } else if (recLower.includes('مصنع') || recLower.includes('المصنع')) {
      resolvedAccount = 'المصنع';
      resolvedChannel = methodDisplay;
      accountType = 'مصنع';
    } else if (recLower.includes('مكتب') || recLower.includes('المكتب')) {
      resolvedAccount = 'محفظة المكتب';
      resolvedChannel = 'فودافون كاش';
      accountType = 'محفظة_المكتب';
    } else {
      resolvedAccount = recipientRaw;
      resolvedChannel = methodDisplay;
      accountType = 'أخرى';
    }
  }

  const isValid = (errors.length === 0);

  const isWalletAsRec = isOutflow && /(?:فودافون|محفظ[ةه]|مكتب|خزين[ةه])/i.test(recipientRaw);
  const finalBeneficiary = isWalletAsRec ? (senderRaw || recipientRaw) : (recipientRaw || 'المصنع');
  if (isWalletAsRec) {
    if (recLower.includes('1')) resolvedChannel = 'محفظة كاش المكتب (فودافون 1)';
    else if (recLower.includes('2')) resolvedChannel = 'محفظة كاش المكتب (فودافون 2)';
    else resolvedChannel = 'محفظة كاش المكتب';
  }

  return {
    isValid,
    movementType,
    isOutflow,
    customerName: senderRaw,
    sender: senderRaw,
    method: methodDisplay || methodRaw,
    methodKey,
    amount,
    recipient: isOutflow ? finalBeneficiary : (resolvedAccount || recipientRaw),
    beneficiary: finalBeneficiary,
    rawRecipient: recipientRaw,
    statement: statementRaw,
    purpose: statementRaw,
    channel: resolvedChannel,
    accountType,
    errors,
    missing,
    notes: statementRaw ? [statementRaw] : [],
    rawText: text
  };
}

function normalizeToDDMMYYYY(dateStr, timestamp) {
  let s = normalizeArabicDigits(dateStr || '').replace(/[\u200e\u200f\u202a-\u202e]/g, '').trim();
  const m1 = s.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})$/);
  if (m1) {
    let p1 = parseInt(m1[1], 10);
    let p2 = parseInt(m1[2], 10);
    let y = parseInt(m1[3], 10);
    if (y < 100) y += 2000;
    let d = p1;
    let m = p2;
    if (p1 <= 12 && p2 > 12) {
      m = p1;
      d = p2;
    }
    return `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`;
  }

  if (timestamp) {
    const dt = new Date(timestamp);
    if (!isNaN(dt.getTime())) {
      const d = String(dt.getDate()).padStart(2, '0');
      const m = String(dt.getMonth() + 1).padStart(2, '0');
      const y = dt.getFullYear();
      return `${d}/${m}/${y}`;
    }
  }
  return dateStr;
}

/**
 * Parses exported WhatsApp chat texts or pasted multiline transfer dumps
 */
function parseExportedChat(text) {
  if (!text) return [];

  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const messages = [];
  let currentMsg = null;

  const headerRegex1 = /^\[?(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM|ص|م)?)\]?\s*[-–:]?\s*([^:]+):\s*(.*)$/i;
  const headerRegex2 = /^(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM|ص|م)?)\s*-\s*([^:]+):\s*(.*)$/i;

  let hasHeaders = false;
  for (const line of lines) {
    if (headerRegex1.test(line) || headerRegex2.test(line)) {
      hasHeaders = true;
      break;
    }
  }

  if (hasHeaders) {
    for (const line of lines) {
      const m = line.match(headerRegex1) || line.match(headerRegex2);
      if (m) {
        if (currentMsg && currentMsg.body.trim()) messages.push(currentMsg);
        currentMsg = {
          dateStr: normalizeToDDMMYYYY(m[1]),
          timeStr: normalizeArabicDigits(m[2]).trim(),
          sender: m[3].trim(),
          body: m[4] ? m[4].trim() : ''
        };
      } else if (currentMsg) {
        currentMsg.body += '\n' + line;
      }
    }
    if (currentMsg && currentMsg.body.trim()) messages.push(currentMsg);
  } else {
    // Blocks separated by double newlines or lines starting with 'وارد' or 'صادر'
    const blocks = text.split(/\n\s*\n+/);
    for (const b of blocks) {
      if (b.trim()) {
        messages.push({
          dateStr: '',
          timeStr: '',
          sender: 'استيراد يدوي',
          body: b.trim()
        });
      }
    }
  }

  return messages;
}

module.exports = {
  normalizeArabicDigits,
  normalizeToDDMMYYYY,
  isTransferMessage,
  parseTransfer,
  parseStructuredTransfer,
  parseUnifiedTransfer,
  parseExportedChat,
  ALLOWED_METHODS_CONFIG
};
