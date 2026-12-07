import { cleanText, normalizeAlef, normalizeArabicDigits } from './normalize';

export interface AllowedMethodConfig {
  key: string;
  canonical: string;
  display: string;
  recipientLabel: string;
  regex: RegExp;
}

export const ALLOWED_METHODS_CONFIG: AllowedMethodConfig[] = [
  { key: 'فودافون1', canonical: 'فودافون1', display: 'فودافون كاش', recipientLabel: 'فودافون 1', regex: /^(?:فو?ا?د[ا]?فون\s*1|فو?ا?د[ا]?فون\s*كاش\s*1|خط\s*1)$/i },
  { key: 'فودافون2', canonical: 'فودافون2', display: 'فودافون كاش', recipientLabel: 'فودافون 2', regex: /^(?:فو?ا?د[ا]?فون\s*2|فو?ا?د[ا]?فون\s*كاش\s*2|خط\s*2)$/i },
  { key: 'محفظة', canonical: 'محفظة', display: 'فودافون كاش', recipientLabel: 'محفظة كاش', regex: /^(?:محفظ[ةه]|كاش|محفظ[ةه]\s*كاش|فو?ا?د[ا]?فون|فو?ا?د[ا]?فون\s*كاش)$/i },
  { key: 'انستاباي', canonical: 'انستاباي', display: 'إنستاباي', recipientLabel: 'إنستاباي', regex: /^(?:انستاباي|انستا\s*باي|انستا|إنستاباي|إنستا|instapay)$/i },
  { key: 'بنكي', canonical: 'بنكي', display: 'تحويل بنكي', recipientLabel: 'المصنع', regex: /^(?:بنكي|بنك|تحويل\s*بنكي|حساب\s*بنكي)$/i },
  { key: 'نقدي', canonical: 'نقدي', display: 'نقدي', recipientLabel: 'خزينة المكتب', regex: /^(?:نقدي|نقدى|يدوي|خزينة|خزينه)$/i },
  { key: 'شيك', canonical: 'شيك', display: 'شيك', recipientLabel: 'شيك مصرفي', regex: /^(?:شيك|شيكات|شيك\s*مصرفي)$/i },
];

/**
 * Detects aggregate/summary total messages (e.g. "اجمالى التحويل /85000 جنيه المصنع")
 * so they are NEVER double-counted as a separate transfer or outflow.
 */
export function isSummaryTransferMessage(text: string): boolean {
  if (!text) return false;
  const norm = normalizeArabicDigits(cleanText(text));
  return (
    /(?:إجمال[يى]|اجمال[يى]|الإجمال[يى]|الاجمال[يى]|مجموع)\s*(?:ال)?(?:تحويل(?:ات)?|المنصرف(?:ات)?|المدفوعات|التحصيل(?:ات)?)/i.test(norm) ||
    /(?:^|\n)\s*(?:إجمال[يى]|اجمال[يى]|الإجمال[يى]|الاجمال[يى])\s*[:/=\-\s]*\d/i.test(norm)
  );
}

/**
 * Filters pure non-financial group chatter ("تمام"، "شكراً"، "👍"، short questions with no numbers/methods)
 * so the Transfers group doesn't flood Telegram with false rejection cards.
 */
export function isChatterMessage(text: string): boolean {
  const norm = normalizeArabicDigits(cleanText(text)).trim();
  if (!norm) return true;
  if (/^(?:تمام|تم|حاضر|شكرا|شكراً|الله ينور|تسلم|وصل|وصلت|ماشي|ماشى|اوك|ok|👍|👌|✅|❤️|🙏|صباح الخير|مساء الخير|السلام عليكم|وعليكم السلام)+[\s!?.،]*$/i.test(norm)) {
    return true;
  }
  const hasAmount = /\b\d{2,7}(?:\.\d+)?\b/.test(norm);
  const hasFinancialKeyword = /(?:وارد|صادر|منصرف|فو?ا?د[ا]?فون|انستا|إنستا|instapay|بنك|محفظ[ةه]|كاش|نقد[يى]|شيك|تحويل|عربون|تحصيل|تعديل|إلغاء|الغاء|لاغي)/i.test(norm);
  if (!hasAmount && !hasFinancialKeyword && norm.length < 120) {
    return true;
  }
  return false;
}

function looksLikeStatementLine(s: string): boolean {
  return /(?:تحصيل|عربون|مديوني[ةه]|تسديد|دفعة|دفعه|استلمت|لم\s*تخرج|تحت\s*الحساب|باقي|مقدم|إكرامي[ةه]|اكرامي[ةه]|مرتجع|توريد|فاتور[ةه]|طلبي[ةه]|حساب|شغل)/i.test(s);
}

function looksLikeKnownAccountLine(s: string): boolean {
  const norm = normalizeAlef(s || '').trim();
  if (/(?:المكتب|مكتب|المصنع|مصنع|محمد\s*ابو\s*العز|محمد\s*عادل|محفظ[ةه]|خزين[ةه]|01099009123|01007700721|01019800238|01015013929|01010632760)/i.test(norm)) {
    return true;
  }
  // Standalone "أبو العز" / "أ/ أبو العز" ONLY (NEVER match customer names like "حسام ابو العز"!)
  if (/^(?:ا|أ|م|الاستاذ|استاذ)?\s*[/.\-\s]*ابو\s*العز$/i.test(norm)) {
    return true;
  }
  return false;
}

export interface UnifiedTransferResult {
  isValid: boolean;
  movementType: 'وارد' | 'صادر' | '';
  isOutflow: boolean;
  customerName: string;
  sender: string;
  method: string;
  methodKey: string;
  amount: number;
  recipient: string;
  beneficiary: string;
  rawRecipient: string;
  statement: string;
  purpose: string;
  channel: string;
  accountType: string;
  errors: string[];
  missing: string[];
  notes: string[];
  rawText: string;
  needsReview?: boolean;
}

export interface LegacyTransferResult {
  customerName: string;
  amount: number;
  method: string;
  recipient: string;
  channel: string;
  accountType: string;
  purpose: string;
  rawText: string;
  notes: string[];
}

export interface ExportedChatMessage {
  dateStr: string;
  timeStr: string;
  sender: string;
  body: string;
}

export interface FactoryOutflowParsed {
  amount: number;
  type: string;
  beneficiary: string;
  channel: string;
  notes: string;
}

function matchPaymentMethod(rawMethod: string, exactOnly = false): AllowedMethodConfig | null {
  if (!rawMethod) return null;
  const clean = normalizeArabicDigits(rawMethod.trim()).replace(/^[:/=\-\s]+/, '');
  for (const m of ALLOWED_METHODS_CONFIG) {
    if (m.regex.test(clean) || clean.toLowerCase() === m.key) return m;
  }
  if (exactOnly) return null;
  if (/فو?ا?د[ا]?فون\s*(?:كاش\s*)?1/i.test(clean)) return ALLOWED_METHODS_CONFIG[0];
  if (/فو?ا?د[ا]?فون\s*(?:كاش\s*)?2/i.test(clean)) return ALLOWED_METHODS_CONFIG[1];
  for (const m of ALLOWED_METHODS_CONFIG) {
    if (clean.includes(m.key)) return m;
  }
  return null;
}

export function parseUnifiedTransfer(text: string): UnifiedTransferResult {
  if (!text) {
    return {
      isValid: false,
      movementType: '',
      isOutflow: false,
      customerName: '',
      sender: '',
      method: '',
      methodKey: '',
      amount: 0,
      recipient: '',
      beneficiary: '',
      rawRecipient: '',
      statement: '',
      purpose: '',
      channel: '',
      accountType: '',
      errors: ['الرسالة فارغة'],
      missing: ['كل البيانات'],
      notes: [],
      rawText: '',
    };
  }

  if (isSummaryTransferMessage(text)) {
    return {
      isValid: false,
      movementType: '',
      isOutflow: false,
      customerName: '',
      sender: '',
      method: '',
      methodKey: '',
      amount: 0,
      recipient: '',
      beneficiary: '',
      rawRecipient: '',
      statement: '',
      purpose: '',
      channel: '',
      accountType: '',
      errors: ['رسالة ملخص إجمالي وليست حركة تحويل منفردة'],
      missing: [],
      notes: [],
      rawText: text,
    };
  }

  const norm = normalizeArabicDigits(cleanText(text));
  const lines = norm
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  let typeRaw = '';
  let senderRaw = '';
  let methodRaw = '';
  let amountRaw = '';
  let recipientRaw = '';
  let statementRaw = '';

  const matchedIndices = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const mType = line.match(/^(?:(?:نوع\s*الحركة|نوع\s*الحركه|الحركة|الحركه)\s*[:/=\-]\s*(.+)|(وارد|صادر|منصرف))$/i);
    if (mType) {
      typeRaw = (mType[1] || mType[2]).trim();
      matchedIndices.add(i);
      continue;
    }
    const mSender = line.match(/^(?:الراسل|المرسل|المحول|العميل)\s*[:/=\-]\s*(.+)/i);
    if (mSender) {
      senderRaw = mSender[1].trim();
      matchedIndices.add(i);
      continue;
    }
    const mMethod = line.match(/^(?:طريقة\s*الدفع|طريقه\s*الدفع|وسيلة\s*الدفع|طريقة\s*التحويل)\s*[:/=\-]\s*(.+)/i);
    if (mMethod) {
      methodRaw = mMethod[1].trim();
      matchedIndices.add(i);
      continue;
    }
    const mAmount = line.match(/^(?:المبلغ|المبلغ\s*المدفوع|القيمة|مبلغ)\s*[:/=\-]\s*([0-9,.]+)/i);
    if (mAmount) {
      amountRaw = mAmount[1].trim();
      matchedIndices.add(i);
      continue;
    }
    const mRecipient = line.match(/^(?:المرسل\s*إليه|المرسل\s*اليه|المستلم|جهة\s*الاستلام|جهه\s*الاستلام|المستفيد|إلى|الي)\s*[:/=\-]\s*(.+)/i);
    if (mRecipient) {
      recipientRaw = mRecipient[1].trim();
      matchedIndices.add(i);
      continue;
    }
    const mNotes = line.match(/^(?:البيان|ملاحظات|ملاحظه|ملاحظة|الغرض|التفاصيل)\s*[:/=\-]\s*(.+)/i);
    if (mNotes) {
      statementRaw = mNotes[1].trim();
      matchedIndices.add(i);
      continue;
    }
  }

  const isBareMode = !typeRaw && !methodRaw && !senderRaw && lines.length >= 3;
  if (isBareMode || (lines.length >= 3 && (!methodRaw || !amountRaw || !senderRaw || !recipientRaw || !statementRaw))) {
    const unassigned: Array<{ original: string; clean: string; index: number }> = [];
    for (let i = 0; i < lines.length; i++) {
      if (matchedIndices.has(i)) continue;
      const l = lines[i];
      const cleaned = l.replace(/^[^:/=\-]{2,15}\s*[:/=\-]\s*/, '').trim();
      unassigned.push({ original: l, clean: cleaned, index: i });
    }

    // 1. Detect movement type (وارد / صادر) from ANY line (order-agnostic!)
    if (!typeRaw) {
      for (let i = 0; i < unassigned.length; i++) {
        const lower = unassigned[i].clean.toLowerCase();
        if (/^(?:وارد|تحويل\s*وارد)$/.test(lower) || (i === 0 && lower.includes('وارد'))) {
          typeRaw = 'وارد';
          unassigned.splice(i, 1);
          break;
        }
        if (/^(?:صادر|منصرف|تحويل\s*صادر)$/.test(lower) || (i === 0 && (lower.includes('صادر') || lower.includes('منصرف')))) {
          typeRaw = 'صادر';
          unassigned.splice(i, 1);
          break;
        }
      }
    }

    // 2. Detect Amount (pure number line first, then inline "5000 ج / 5000 فودافون 1" ignoring phone numbers)
    if (!amountRaw) {
      for (let i = 0; i < unassigned.length; i++) {
        const match = unassigned[i].clean.match(/^([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)\s*(?:ج|جنيه|ج\.م)?$/);
        if (match) {
          const cleanNum = match[1].replace(/,/g, '');
          const val = parseFloat(cleanNum);
          if (val > 0 && !/^01[0125]\d{8}$/.test(cleanNum)) {
            amountRaw = cleanNum;
            unassigned.splice(i, 1);
            break;
          }
        }
      }
      if (!amountRaw) {
        for (let i = 0; i < unassigned.length; i++) {
          const noPhone = unassigned[i].clean.replace(/01[0125]\d{8}/g, ' ');
          const mInline = noPhone.match(/(?:^|\s)([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)\s*(?:ج|جنيه|ج\.م)?(?:\s|$)/);
          if (mInline) {
            const cleanNum = mInline[1].replace(/,/g, '');
            const val = parseFloat(cleanNum);
            if (val >= 10 && val < 10_000_000) {
              amountRaw = cleanNum;
              const leftover = unassigned[i].clean.replace(mInline[0], ' ').replace(/\s+/g, ' ').trim();
              if (leftover.length >= 2) unassigned[i].clean = leftover;
              else unassigned.splice(i, 1);
              break;
            }
          }
        }
      }
    }

    // 3. Detect Payment Method (Pass 1 exact line, Pass 2 substring)
    if (!methodRaw) {
      for (let i = 0; i < unassigned.length; i++) {
        const matched = matchPaymentMethod(unassigned[i].clean, true);
        if (matched) {
          methodRaw = matched.key;
          unassigned.splice(i, 1);
          break;
        }
      }
      if (!methodRaw) {
        for (let i = 0; i < unassigned.length; i++) {
          const matched = matchPaymentMethod(unassigned[i].clean, false);
          if (matched) {
            methodRaw = matched.key;
            // Keep line if it ALSO contains a person/account name (e.g. "فودافون أ محمد ابو العز")
            if (!looksLikeKnownAccountLine(unassigned[i].clean) || unassigned[i].clean.length <= 14) {
              unassigned.splice(i, 1);
            }
            break;
          }
        }
      }
    }

    // 4. Semantic Classification of remaining lines (order-agnostic!)
    const isOutHint = typeRaw.includes('صادر') || typeRaw.includes('منصرف');

    // 4a. Extract Statement/Purpose line regardless of where employee placed it
    if (!statementRaw) {
      for (let i = unassigned.length - 1; i >= 0; i--) {
        if (looksLikeStatementLine(unassigned[i].clean) && !looksLikeKnownAccountLine(unassigned[i].clean)) {
          statementRaw = unassigned[i].clean;
          unassigned.splice(i, 1);
          break;
        }
      }
    }

    // 4b. Extract Known Account / Recipient line regardless of where employee placed it
    if (isOutHint) {
      // For outflows: "المصنع" is recipient; wallet/rep account is sender
      if (!recipientRaw) {
        for (let i = 0; i < unassigned.length; i++) {
          if (/مصنع/i.test(unassigned[i].clean)) {
            recipientRaw = unassigned[i].clean;
            unassigned.splice(i, 1);
            break;
          }
        }
      }
      if (!senderRaw) {
        for (let i = 0; i < unassigned.length; i++) {
          if (looksLikeKnownAccountLine(unassigned[i].clean)) {
            senderRaw = unassigned[i].clean;
            unassigned.splice(i, 1);
            break;
          }
        }
      }
    } else if (!recipientRaw) {
      for (let i = 0; i < unassigned.length; i++) {
        if (looksLikeKnownAccountLine(unassigned[i].clean)) {
          recipientRaw = unassigned[i].clean;
          unassigned.splice(i, 1);
          break;
        }
      }
    }

    // 4c. Assign remaining lines cleanly (customer/sender first, then recipient, then statement)
    if (!senderRaw && unassigned.length > 0) senderRaw = unassigned.shift()!.clean;
    if (!recipientRaw && unassigned.length > 0) recipientRaw = unassigned.shift()!.clean;
    if (!statementRaw && unassigned.length > 0) statementRaw = unassigned.map((u) => u.clean).join(' - ');

    // Safety guard: On incoming (وارد) transfers, "المكتب" is NEVER the customer/sender when another name was mis-placed in recipientRaw!
    if (!isOutHint && /^(?:ال)?مكتب$/i.test(senderRaw.trim()) && recipientRaw && !/^(?:ال)?مكتب$/i.test(recipientRaw.trim())) {
      const tmp = senderRaw;
      senderRaw = recipientRaw;
      recipientRaw = tmp;
    }
  }

  const errors: string[] = [];
  const missing: string[] = [];

  let movementType: 'وارد' | 'صادر' | '' = '';
  let isOutflow = false;
  const tLower = typeRaw.toLowerCase();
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
    errors.push(
      methodRaw
        ? `طريقة الدفع "${methodRaw}" غير معتمدة. الخيارات المتاحة: (فودافون1 / فودافون2 / محفظة / انستاباي / بنكي / نقدي / شيك)`
        : 'طريقة الدفع غير محددة. الخيارات: (فودافون1 / فودافون2 / محفظة / انستاباي / بنكي / نقدي / شيك)'
    );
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
    if (Number.isNaN(amount) || amount <= 0) {
      missing.push('المبلغ');
      errors.push(`قيمة المبلغ "${amountRaw}" غير صحيحة`);
    }
  }

  if (!recipientRaw || recipientRaw.length < 2) {
    if (!isOutflow && matchedMethod && (methodKey === 'فودافون1' || methodKey === 'فودافون2' || methodKey === 'بنكي')) {
      recipientRaw = matchedMethod.recipientLabel;
    } else if (
      isOutflow &&
      matchedMethod &&
      amount > 0 &&
      /(?:دفعه|دفعة|حساب|مصنع)/i.test(statementRaw || '')
    ) {
      // Outflows like "صادر / محمد عادل / انستاباي / 70000 / دفعة حساب" are always factory payments!
      recipientRaw = 'المصنع';
    } else {
      missing.push('المرسل إليه');
      errors.push('المرسل إليه غير محدد (المستلم)');
    }
  }

  if (!statementRaw) {
    if (movementType && amount > 0 && matchedMethod && senderRaw.length >= 2 && recipientRaw.length >= 2) {
      // Decision A2: Never drop a complete financial movement just because the optional statement line was omitted!
      statementRaw = isOutflow
        ? recipientRaw.includes('مصنع')
          ? 'دفعة للمصنع'
          : 'منصرف صادر'
        : 'تحصيل / دفعة';
    } else {
      missing.push('البيان');
      errors.push('البيان / تفاصيل الحركة غير محددة');
    }
  }

  let resolvedAccount = '';
  let resolvedChannel = '';
  let accountType = '';

  const recLower = recipientRaw.toLowerCase();
  const sendLower = senderRaw.toLowerCase();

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
  } else if (methodKey === 'نقدي') {
    resolvedAccount = recLower.includes('مصنع') ? 'المصنع (نقدي)' : 'خزينة المكتب (نقدي)';
    resolvedChannel = 'نقدي (خزينة المكتب)';
    accountType = 'خزينة_نقدي';
  } else if (methodKey === 'شيك') {
    resolvedAccount = recLower.includes('مصنع') ? 'المصنع (شيك)' : 'شيكات المكتب';
    resolvedChannel = 'شيك';
    accountType = 'شيك';
  } else {
    const routingTarget = isOutflow
      ? `${sendLower} ${recLower} ${statementRaw.toLowerCase()}`
      : recLower || statementRaw.toLowerCase();

    if (routingTarget.includes('ابو العز') || routingTarget.includes('أبو العز') || routingTarget.includes('01099009123')) {
      resolvedAccount = isOutflow ? 'المصنع' : 'أ/ محمد أبو العز';
      resolvedChannel = 'أ/ محمد أبو العز';
      accountType = 'محمد_ابوالعز';
    } else if (
      routingTarget.includes('محمد عادل') ||
      (!isOutflow && recLower.includes('عادل')) ||
      routingTarget.includes('01007700721') ||
      routingTarget.includes('01019800238')
    ) {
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

  const isWalletAsRec = isOutflow && /^(?:ال)?(?:فو?ا?د[ا]?فون(?:\s*[12])?|محفظ[ةه]|مكتب|خزين[ةه])$/i.test(recipientRaw.trim());
  const isWalletAsSender = isOutflow && /^(?:ال)?(?:فو?ا?د[ا]?فون(?:\s*[12])?|محفظ[ةه]|مكتب|خزين[ةه])$/i.test(senderRaw.trim());
  const finalBeneficiary = isWalletAsRec
    ? !isWalletAsSender && senderRaw
      ? senderRaw
      : 'المصنع'
    : recipientRaw || 'المصنع';
  if (isWalletAsRec) {
    if (recLower.includes('1')) resolvedChannel = 'محفظة كاش المكتب (فودافون 1)';
    else if (recLower.includes('2')) resolvedChannel = 'محفظة كاش المكتب (فودافون 2)';
    else resolvedChannel = 'محفظة كاش المكتب';
  }

  return {
    isValid: errors.length === 0,
    movementType,
    isOutflow,
    customerName: senderRaw,
    sender: senderRaw,
    method: methodDisplay || methodRaw,
    methodKey,
    amount,
    recipient: isOutflow ? finalBeneficiary : resolvedAccount || recipientRaw,
    beneficiary: finalBeneficiary,
    rawRecipient: recipientRaw,
    statement: statementRaw,
    purpose: statementRaw,
    channel: resolvedChannel,
    accountType,
    errors,
    missing,
    notes: statementRaw ? [statementRaw] : [],
    rawText: text,
  };
}

export function parseLegacyTransfer(text: string): LegacyTransferResult {
  const normText = normalizeArabicDigits(cleanText(text));
  const rawLines = cleanText(text)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const normLines = normText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const result: LegacyTransferResult = {
    customerName: '',
    amount: 0,
    method: 'أخرى',
    recipient: '',
    channel: '',
    accountType: '',
    purpose: '',
    rawText: text,
    notes: [],
  };
  if (rawLines.length === 0) return result;

  result.customerName = rawLines[0].replace(/^<image omitted>\s*/i, '').replace(/^[-–*•\s]+/, '').trim();

  for (const line of normLines) {
    const amtMatch = line.match(/(?:مبلغ\s*[:/]?\s*)?([0-9]+(?:\.[0-9]+)?)\s*(?:ج|جنيه|ج\.م)?/);
    if (amtMatch && !result.amount) {
      const val = parseFloat(amtMatch[1]);
      if (val >= 50 && val < 10_000_000 && !/^01[0125]\d{8}$/.test(amtMatch[1])) {
        result.amount = val;
        break;
      }
    }
  }

  const detailsLines = normLines.slice(1).join('\n').toLowerCase();
  const allText = normText.toLowerCase();
  const isBank = detailsLines.includes('بنكي') || detailsLines.includes('بنك') || detailsLines.includes('حساب');
  const isAbuElEzz =
    detailsLines.includes('ابو العز') ||
    detailsLines.includes('أبو العز') ||
    detailsLines.includes('ابوالعز') ||
    detailsLines.includes('أبوالعز') ||
    detailsLines.includes('01099009123');
  const isAdel =
    detailsLines.includes('محمد عادل') ||
    detailsLines.includes('عادل') ||
    detailsLines.includes('01007700721') ||
    detailsLines.includes('01019800238');
  const isInsta =
    detailsLines.includes('انستا') ||
    detailsLines.includes('انستاباي') ||
    detailsLines.includes('instapay') ||
    detailsLines.includes('إنستاباي');
  const isFactory =
    detailsLines.includes('المصنع') ||
    detailsLines.includes('مصنع') ||
    allText.includes('الى المصنع') ||
    allText.includes('للمصنع');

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
  } else if (isAdel) {
    result.recipient = 'أ/ محمد عادل';
    result.accountType = 'فرع';
    result.method = isInsta ? 'إنستاباي' : 'فودافون كاش';
    result.channel = isInsta ? 'إنستاباي (01007700721)' : 'محفظة كاش (01007700721 / 01019800238)';
  } else if (isAbuElEzz) {
    result.recipient = 'أ/ محمد أبو العز';
    result.accountType = 'فرع';
    result.method = isInsta ? 'إنستاباي' : 'فودافون كاش';
    result.channel = isInsta ? 'إنستاباي (01099009123)' : 'محفظة كاش (01099009123)';
  } else {
    result.recipient = 'محفظة المكتب (فرع وسط الدلتا)';
    result.accountType = 'محفظة_المكتب';
    result.method = 'فودافون كاش';
    result.channel = 'محفظة كاش المكتب (01015013929 / 01010632760)';
  }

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

export function parseFactoryOutflow(text: string, sender: string, senderName: string): FactoryOutflowParsed | null {
  const norm = normalizeArabicDigits(cleanText(text));
  if (/إذن\s*مرتجع|اذن\s*مرتجع|إذن\s*معالجه|اذن\s*معالجه/i.test(norm)) {
    return null;
  }
  // Never double-count daily/batch summary totals (e.g. "اجمالى التحويل /85000 جنيه المصنع")
  if (isSummaryTransferMessage(norm)) {
    return null;
  }
  const numMatch = norm.match(/\d+(?:\.\d+)?/);
  const amount = numMatch ? parseFloat(numMatch[0]) : 0;
  if (!amount || Number.isNaN(amount) || amount <= 0) return null;

  const isTip = /اكرامي|إكرامي/i.test(norm);
  const isCash = /نقدي\s*المكتب/i.test(norm);
  if (!isTip && !isCash && amount < 50) return null;

  let type = 'تحويل فودافون كاش للمصنع';
  let beneficiary = 'المصنع';

  if (isTip) {
    type = 'إكرامية سائق / مندوب';
    beneficiary = text.replace(/^(?:اكراميه|إكراميه|اكرامية|إكرامية)\s*/, '').trim() || 'سائق / مندوب';
  } else if (isCash) {
    type = 'سحب كاش لخزينة المكتب (نقدي المكتب)';
    beneficiary = 'خزينة المكتب';
  }

  let channel = 'محفظة كاش المكتب (01015013929 / 01010632760)';
  const combined = `${senderName} ${sender} ${norm}`.toLowerCase();

  if (
    combined.includes('aboelezz') ||
    combined.includes('ابوالعز') ||
    combined.includes('أبو العز') ||
    combined.includes('ابو العز') ||
    combined.includes('01099009123')
  ) {
    channel = 'أ/ محمد أبو العز';
    if (!isTip && !isCash) type = 'تحويل للمصنع من أ/ محمد أبو العز';
  } else if (
    combined.includes('adel') ||
    combined.includes('محمد عادل') ||
    combined.includes('01007700721') ||
    combined.includes('01019800238')
  ) {
    channel = 'أ/ محمد عادل';
    if (!isTip && !isCash) type = 'تحويل للمصنع من أ/ محمد عادل';
  }

  return { amount, type, beneficiary, channel, notes: text };
}

export type QuickTransferCommand =
  | { type: 'cancel' }
  | {
      type: 'edit';
      amount?: number;
      method?: string;
      methodKey?: string;
      recipient?: string;
      accountType?: string;
      channel?: string;
      customerName?: string;
    }
  | null;

/**
 * Parses employee quick-edit replies in the Transfers / Factory group, e.g.:
 * - "تعديل\n540" or "تعديل 540" or "تعديل المبلغ 540"
 * - "تعديل الحساب فودافون 2" or "تعديل الطريقة انستا"
 * - "تعديل العميل محمد أحمد"
 * - "إلغاء" / "إلغاء التحويل" / "لاغي"
 */
export function parseQuickTransferCommand(body: string): QuickTransferCommand {
  const norm = normalizeArabicDigits(cleanText(body))
    .replace(/^[\u2B05\u25C0\uFE0F⬅◀•\-*📌✏️🚫\s]+/gu, '')
    .trim();
  if (!norm) return null;

  if (/^(?:إلغاء|الغاء|لاغي|لاغى|ملغي|ملغى)(?:\s*(?:التحويل|الحركة|الحركه|المنصرف))?$/i.test(norm)) {
    return { type: 'cancel' };
  }

  if (!/^(?:تعديل|تغيير|تحديث)(?:\s|[:/\-\n]|$)/i.test(norm)) return null;

  const rest = norm.replace(/^(?:تعديل|تغيير|تحديث)\s*[:/\-\n]*\s*/i, '').trim();
  if (!rest) return null;

  // Guard: if employee pasted a full 4+ line structured transfer under "تعديل", let full parser handle it
  const lines = rest
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length >= 4 && /^(?:وارد|صادر|منصرف)/i.test(lines[0])) {
    return null;
  }

  const patch: {
    type: 'edit';
    amount?: number;
    method?: string;
    methodKey?: string;
    recipient?: string;
    accountType?: string;
    channel?: string;
    customerName?: string;
  } = { type: 'edit' };

  // 1. Customer/Sender edit
  const custMatch = rest.match(/^(?:العميل|الراسل|الاسم|اسم\s*العميل)\s*[:/\-\s]+(.+)$/im);
  if (custMatch && custMatch[1].trim().length >= 2) {
    patch.customerName = custMatch[1].trim();
  }

  // 2. Amount edit (ignore Egyptian phone numbers 01xxxxxxxxx)
  const restNoPhones = rest.replace(/01[0125]\d{8}/g, ' ');
  const amtMatch =
    restNoPhones.match(/(?:المبلغ|القيمة|مبلغ)\s*[:/\-\s]*(\d+(?:,\d{3})*(?:\.\d+)?)/i) ||
    restNoPhones.match(/(?:^|\n)\s*(\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:ج|جنيه|ج\.م)?(?:\s|$)/);
  if (amtMatch) {
    const val = parseFloat(amtMatch[1].replace(/,/g, ''));
    if (!Number.isNaN(val) && val > 0 && val < 10_000_000) {
      patch.amount = val;
    }
  }

  // 3. Payment Method / Account / Recipient edit
  const lower = rest.toLowerCase();
  const matchedMethod = matchPaymentMethod(rest, false);
  if (matchedMethod) {
    patch.method = matchedMethod.display;
    patch.methodKey = matchedMethod.canonical;
    if (matchedMethod.canonical === 'فودافون1') {
      patch.recipient = 'فودافون 1';
      patch.channel = 'فودافون كاش - خط 1';
      patch.accountType = 'محفظة_المكتب_1';
    } else if (matchedMethod.canonical === 'فودافون2') {
      patch.recipient = 'فودافون 2';
      patch.channel = 'فودافون كاش - خط 2';
      patch.accountType = 'محفظة_المكتب_2';
    } else if (matchedMethod.canonical === 'بنكي') {
      patch.recipient = 'المصنع';
      patch.channel = 'تحويل بنكي مباشر للمصنع';
      patch.accountType = 'مصنع';
    }
  }

  if (lower.includes('أبو العز') || lower.includes('ابو العز') || lower.includes('01099009123')) {
    patch.recipient = 'أ/ محمد أبو العز';
    patch.channel = 'أ/ محمد أبو العز';
    patch.accountType = 'محمد_ابوالعز';
  } else if (lower.includes('محمد عادل') || lower.includes('01007700721') || lower.includes('01019800238')) {
    patch.recipient = 'أ/ محمد عادل';
    patch.channel = 'أ/ محمد عادل';
    patch.accountType = 'محمد_عادل';
  } else if (!patch.recipient && (lower.includes('محفظة المكتب') || lower.includes('المكتب'))) {
    patch.recipient = 'محفظة المكتب';
    patch.channel = 'فودافون كاش';
    patch.accountType = 'محفظة_المكتب';
  } else if (!patch.recipient && lower.includes('المصنع')) {
    patch.recipient = 'المصنع';
    patch.accountType = 'مصنع';
  }

  if (patch.amount || patch.method || patch.recipient || patch.customerName) {
    return patch;
  }
  return null;
}

export function normalizeToDDMMYYYY(dateStr: string): string {
  const s = normalizeArabicDigits(dateStr || '')
    .replace(/[\u200e\u200f\u202a-\u202e]/g, '')
    .trim();
  const m1 = s.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})$/);
  if (m1) {
    const p1 = parseInt(m1[1], 10);
    const p2 = parseInt(m1[2], 10);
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
  return dateStr;
}

export function parseExportedChat(text: string): ExportedChatMessage[] {
  if (!text) return [];
  const lines = cleanText(text).split('\n');
  const messages: ExportedChatMessage[] = [];
  let currentMsg: ExportedChatMessage | null = null;

  const headerRegex1 =
    /^\[?(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM|ص|م)?)\]?\s*[-–:]?\s*([^:]+):\s*(.*)$/i;
  const headerRegex2 =
    /^(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM|ص|م)?)\s*-\s*([^:]+):\s*(.*)$/i;

  const hasHeaders = lines.some((l) => headerRegex1.test(l) || headerRegex2.test(l));

  if (hasHeaders) {
    for (const line of lines) {
      const m = line.match(headerRegex1) || line.match(headerRegex2);
      if (m) {
        if (currentMsg && currentMsg.body.trim()) messages.push(currentMsg);
        currentMsg = {
          dateStr: normalizeToDDMMYYYY(m[1]),
          timeStr: normalizeArabicDigits(m[2]).trim(),
          sender: m[3].trim(),
          body: m[4] ? m[4].trim() : '',
        };
      } else if (currentMsg) {
        currentMsg.body += `\n${line}`;
      }
    }
    if (currentMsg && currentMsg.body.trim()) messages.push(currentMsg);
  } else {
    const blocks = cleanText(text).split(/\n\s*\n+/);
    for (const b of blocks) {
      if (b.trim()) {
        messages.push({ dateStr: '', timeStr: '', sender: 'استيراد يدوي', body: b.trim() });
      }
    }
  }
  return messages;
}
