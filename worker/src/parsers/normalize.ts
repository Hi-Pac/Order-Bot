const EASTERN_ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

export function normalizeArabicDigits(str: string | null | undefined): string {
  if (!str) return '';
  return String(str).replace(/[٠-٩]/g, (d) => String(EASTERN_ARABIC_DIGITS.indexOf(d)));
}

export function cleanText(text: string | null | undefined): string {
  if (!text) return '';
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

export function normalizeAlef(str: string | null | undefined): string {
  if (!str) return '';
  return String(str)
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي');
}

export function normalizeArabicName(s: string | null | undefined): string {
  return (s || '')
    .replace(
      /^(?:ا|أ|إ|آ|م|د|ك|الحاج|الحاجه|الحاجة|السيد|الاستاذ|الأستاذ|المهندس|شركة|شركه|محل|معرض)\s*[\/:\-\s]\s*/g,
      ''
    )
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\u0621-\u064Aa-zA-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function formatCairoDate(dateInput?: Date | string | number): string {
  const d = dateInput ? new Date(dateInput) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('day')}/${get('month')}/${get('year')}`;
}

export function formatCairoTime(dateInput?: Date | string | number): string {
  const d = dateInput ? new Date(dateInput) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('en-US', {
    timeZone: 'Africa/Cairo',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });
}

export function toCairoYMD(dateInput?: Date | string | number | null): string {
  if (!dateInput) return '';
  if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())) {
    return dateInput.trim();
  }
  const d = new Date(dateInput);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function currentCairoYM(): string {
  return toCairoYMD(new Date()).slice(0, 7);
}

export function round2(n: number): number {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

export function getMethodTag(methodKey = '', methodStr = '', channel = ''): string {
  const combined = normalizeAlef(`${methodKey} ${methodStr} ${channel}`.toLowerCase());
  if (
    combined.includes('فودافون1') ||
    combined.includes('فودافون 1') ||
    combined.includes('خط 1') ||
    combined.includes('01015013929') ||
    combined.includes('vf1')
  ) {
    return 'VF1';
  }
  if (
    combined.includes('فودافون2') ||
    combined.includes('فودافون 2') ||
    combined.includes('خط 2') ||
    combined.includes('01010632760') ||
    combined.includes('vf2')
  ) {
    return 'VF2';
  }
  if (combined.includes('انستا') || combined.includes('instapay') || combined.includes('ip')) return 'IP';
  if (combined.includes('بنك') || combined.includes('بنكي') || combined.includes('bnk')) return 'BNK';
  if (combined.includes('نقد') || combined.includes('كاش يدوي') || combined.includes('خزين') || combined.includes('csh')) {
    return 'CSH';
  }
  if (combined.includes('شيك') || combined.includes('chk')) return 'CHK';
  if (combined.includes('محفظ') || combined.includes('كاش') || combined.includes('wlt')) return 'WLT';
  return 'TRF';
}

export function generateOrderId(timestamp: string | Date, existingIds: Set<string>): string {
  const d = new Date(timestamp);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo',
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '00';
  const baseId = `ORD-${get('year')}${get('month')}${get('day')}-${get('hour')}${get('minute')}`;
  if (!existingIds.has(baseId)) return baseId;
  let seq = 2;
  while (existingIds.has(`${baseId}-${String(seq).padStart(2, '0')}`)) {
    seq++;
  }
  return `${baseId}-${String(seq).padStart(2, '0')}`;
}

export function generateSmartFinancialId(
  typePrefix: 'IN' | 'OUT',
  methodTag: string,
  timestamp: string | Date,
  existingIds: Set<string>,
  messageDateStr = ''
): string {
  let dd = '';
  let mm = '';
  if (messageDateStr && /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(messageDateStr.trim())) {
    const p = messageDateStr.trim().split('/');
    dd = p[0].padStart(2, '0');
    mm = p[1].padStart(2, '0');
  } else {
    const d = new Date(timestamp);
    const cairoDate = formatCairoDate(d);
    const p = cairoDate.split('/');
    dd = (p[0] || '01').padStart(2, '0');
    mm = (p[1] || '01').padStart(2, '0');
  }
  const dateTag = `${dd}${mm}`;
  const dayPattern = `-${dateTag}-`;

  let countForDay = 0;
  for (const id of existingIds) {
    if (id.includes(dayPattern)) countForDay++;
  }
  let seq = countForDay + 1;
  let candidate = `${typePrefix}-${methodTag}-${dateTag}-${String(seq).padStart(3, '0')}`;
  while (existingIds.has(candidate)) {
    seq++;
    candidate = `${typePrefix}-${methodTag}-${dateTag}-${String(seq).padStart(3, '0')}`;
  }
  return candidate;
}
