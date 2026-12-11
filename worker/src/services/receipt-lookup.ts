import { cleanCustomerForMatch } from '../lib/erp-client';
import { normalizeArabicName } from '../parsers/normalize';
import { BotReceiptAudit, BotTransfer, CustomerAliasEntry } from '../types/models';

export interface ErpCollectionLookupQuery {
  id: string;
  date: string;
  amount: number;
  customerName: string;
  method?: string;
  invoiceSerial?: string;
  notes?: string;
}

export interface MatchedReceiptCandidate {
  auditId: string;
  score: number;
  matchReasons: string[];
  date: string;
  time: string;
  mimeType: string;
  storagePath: string;
  referenceNumber: string;
  visionAmount: number;
  transferAmount: number;
  customerName: string;
  senderName: string;
  channel: string;
  method: string;
  senderAccount: string;
  recipientAccount: string;
  receiptDateTime: string;
  summary: string;
  auditStatus: string;
  signedUrl?: string | null;
}

export interface CollectionReceiptLookupResult {
  collectionId: string;
  bestMatch: MatchedReceiptCandidate | null;
  candidates: MatchedReceiptCandidate[];
}

export function toIsoDate(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }
  const dmy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  return '';
}

function diffDays(isoA: string, isoB: string): number {
  if (!isoA || !isoB) return 999;
  const msA = Date.parse(`${isoA}T00:00:00Z`);
  const msB = Date.parse(`${isoB}T00:00:00Z`);
  if (Number.isNaN(msA) || Number.isNaN(msB)) return 999;
  return Math.round(Math.abs(msA - msB) / 86_400_000);
}

function resolveAliasedName(rawName: string, aliases?: Record<string, CustomerAliasEntry>): string {
  const clean = cleanCustomerForMatch(rawName) || normalizeArabicName(rawName);
  if (!clean || !aliases) return clean;
  const direct = aliases[normalizeArabicName(rawName)] || aliases[clean];
  if (direct?.erpName) {
    return cleanCustomerForMatch(direct.erpName) || normalizeArabicName(direct.erpName);
  }
  for (const [k, v] of Object.entries(aliases)) {
    if (cleanCustomerForMatch(k) === clean && v?.erpName) {
      return cleanCustomerForMatch(v.erpName) || normalizeArabicName(v.erpName);
    }
  }
  return clean;
}

function scoreCustomerSimilarity(
  erpCustomerName: string,
  candidateNames: string[],
  aliases?: Record<string, CustomerAliasEntry>
): { pts: number; reason: string } {
  const erpClean = cleanCustomerForMatch(erpCustomerName) || normalizeArabicName(erpCustomerName);
  if (!erpClean || erpClean.length < 2) return { pts: 0, reason: '' };
  const erpTokens = erpClean.split(/\s+/).filter((t) => t.length >= 2);

  let bestPts = 0;
  let bestReason = '';

  for (const raw of candidateNames) {
    if (!raw || !String(raw).trim()) continue;
    const rawClean = cleanCustomerForMatch(raw) || normalizeArabicName(raw);
    const aliased = resolveAliasedName(raw, aliases);

    if (aliased && aliased === erpClean) {
      return { pts: 45, reason: aliased !== rawClean ? 'تطابق اسم العميل (قاعدة تعلم)' : 'تطابق اسم العميل' };
    }
    if (rawClean && rawClean === erpClean) {
      return { pts: 45, reason: 'تطابق اسم العميل' };
    }
    if (rawClean && rawClean.length >= 4 && (rawClean.includes(erpClean) || erpClean.includes(rawClean))) {
      if (bestPts < 32) {
        bestPts = 32;
        bestReason = 'تطابق جزئي لاسم العميل';
      }
      continue;
    }
    if (erpTokens.length >= 2 && rawClean) {
      const candSet = new Set(rawClean.split(/\s+/).filter((t) => t.length >= 2));
      const overlap = erpTokens.filter((t) => candSet.has(t));
      if (overlap.length >= 2) {
        const pts = overlap.length === erpTokens.length ? 38 : 28;
        if (pts > bestPts) {
          bestPts = pts;
          bestReason = 'تطابق كلمات من اسم العميل';
        }
      } else if (overlap.length === 1 && overlap[0].length >= 4 && bestPts < 14) {
        bestPts = 14;
        bestReason = 'تشابه جزئي في الاسم';
      }
    }
  }

  return { pts: bestPts, reason: bestReason };
}

function isCashCollectionMethod(raw: string): boolean {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return false;
  if (s === 'cash' || s === 'cash_factory' || s === 'none' || s === 'نقدي' || s === 'كاش') return true;
  if (s.includes('cash') && !s.includes('vodafone') && !s.includes('wallet')) return true;
  if (
    s.includes('نقدي') &&
    !s.includes('فودافون') &&
    !s.includes('انستا') &&
    !s.includes('إنستا') &&
    !s.includes('بنك') &&
    !s.includes('تحويل') &&
    !s.includes('محفظ')
  ) {
    return true;
  }
  return false;
}

function classifyMethodFamily(raw: string): string {
  const s = String(raw || '').toLowerCase();
  if (!s || isCashCollectionMethod(s)) return '';
  if (s.includes('vodafone') || s.includes('فودافون') || s.includes('محفظ')) return 'vodafone';
  if (s.includes('instapay') || s.includes('انستا') || s.includes('إنستا') || s.includes('bank') || s.includes('بنك') || s.includes('تحويل')) return 'bank';
  if (s.includes('check') || s.includes('شيك')) return 'check';
  return '';
}

function buildEnrichedReceipts(
  receipts: BotReceiptAudit[],
  transfers: BotTransfer[]
): Array<{ receipt: BotReceiptAudit; transfer: BotTransfer | null; isoDate: string }> {
  const transferById = new Map<string, BotTransfer>();
  const transferByMsg = new Map<string, BotTransfer>();
  for (const t of transfers || []) {
    if (t.id) transferById.set(t.id, t);
    if (t.whatsapp_msg_id) transferByMsg.set(t.whatsapp_msg_id, t);
  }

  return (receipts || [])
    .filter((r) => Boolean(r && r.storage_path && String(r.storage_path).trim()))
    .filter((r) => r.linked_record_type !== 'outflow' && r.vision?.direction !== 'outgoing')
    .map((receipt) => {
      const transfer =
        (receipt.linked_record_id ? transferById.get(receipt.linked_record_id) : undefined) ||
        (receipt.whatsapp_msg_id ? transferByMsg.get(receipt.whatsapp_msg_id) : undefined) ||
        null;
      const isoDate =
        toIsoDate(transfer?.message_date || '') ||
        toIsoDate(receipt.date || '') ||
        toIsoDate(receipt.created_at || '');
      return { receipt, transfer, isoDate };
    });
}

export function lookupReceiptCandidatesForCollection(
  query: ErpCollectionLookupQuery,
  receipts: BotReceiptAudit[],
  transfers: BotTransfer[],
  aliases?: Record<string, CustomerAliasEntry>,
  options?: { maxDayWindow?: number; maxCandidates?: number }
): CollectionReceiptLookupResult {
  const enriched = buildEnrichedReceipts(receipts, transfers);
  return scoreCollectionAgainstEnriched(query, enriched, aliases, options);
}

function scoreCollectionAgainstEnriched(
  query: ErpCollectionLookupQuery,
  enriched: Array<{ receipt: BotReceiptAudit; transfer: BotTransfer | null; isoDate: string }>,
  aliases?: Record<string, CustomerAliasEntry>,
  options?: { maxDayWindow?: number; maxCandidates?: number }
): CollectionReceiptLookupResult {
  // STRICT RULE: Cash collections (نقدي المكتب / نقدي المصنع / cash / none) NEVER have transfer receipts!
  if (isCashCollectionMethod(query.method || '')) {
    return { collectionId: query.id, bestMatch: null, candidates: [] };
  }

  const maxDayWindow = options?.maxDayWindow ?? 4;
  const maxCandidates = options?.maxCandidates ?? 5;
  const queryIso = toIsoDate(query.date);
  const queryAmt = Math.abs(Number(query.amount) || 0);
  const queryMethodFam = classifyMethodFamily(query.method || '');
  const queryNotesAndRef = `${query.notes || ''} ${query.invoiceSerial || ''}`.toLowerCase();

  const scored: MatchedReceiptCandidate[] = [];

  for (const { receipt, transfer, isoDate } of enriched) {
    const dayDelta = queryIso && isoDate ? diffDays(queryIso, isoDate) : 999;

    const refNum = String(receipt.reference_number || receipt.vision?.referenceNumber || '').trim();
    const hasExactRefMatch = refNum.length >= 5 && queryNotesAndRef.includes(refNum.toLowerCase());

    // Skip receipts outside date window unless exact reference number matches
    if (!hasExactRefMatch && dayDelta > maxDayWindow) continue;

    const visionAmt = Math.abs(Number(receipt.vision?.amount) || 0);
    const transferAmt = Math.abs(Number(transfer?.amount) || 0);
    const textAmt = Math.abs(Number((receipt.text_data as { amount?: number })?.amount) || 0);
    const candidateAmounts = [visionAmt, transferAmt, textAmt].filter((a) => a > 0);

    let amtDiff = Number.POSITIVE_INFINITY;
    for (const a of candidateAmounts) {
      const d = Math.abs(queryAmt - a);
      if (d < amtDiff) amtDiff = d;
    }

    // HARD AMOUNT GATE: Unless exact reference number matches, NEVER match a receipt with a different amount!
    // Prevents e.g. a 20,100 EGP receipt from ever appearing on a 3,170 EGP or 240 EGP collection for the same customer.
    if (!hasExactRefMatch) {
      if (queryAmt <= 0 || amtDiff > 10) continue;
    }

    let score = 0;
    const reasons: string[] = [];

    if (hasExactRefMatch) {
      score += 80;
      reasons.push(`تطابق رقم المرجع (${refNum})`);
    }

    if (queryAmt > 0 && amtDiff <= 1) {
      score += 48;
      reasons.push('تطابق تام للمبلغ');
    } else if (queryAmt > 0 && amtDiff <= 10) {
      score += 36;
      reasons.push('تطابق قريب للمبلغ');
    }

    const explicitReceiptCustomer =
      transfer?.customer_name ||
      String((receipt.text_data as { customer_name?: string; customer?: string })?.customer_name || '') ||
      String((receipt.text_data as { customer?: string })?.customer || '') ||
      '';

    const candNames = [
      explicitReceiptCustomer,
      receipt.vision?.senderAccount || '',
      receipt.sender_name || '',
    ];
    const nameMatch = scoreCustomerSimilarity(query.customerName, candNames, aliases);
    if (nameMatch.pts > 0) {
      score += nameMatch.pts;
      reasons.push(nameMatch.reason);
    } else if (!hasExactRefMatch && explicitReceiptCustomer && cleanCustomerForMatch(explicitReceiptCustomer).length >= 3) {
      // Receipt explicitly belongs to a DIFFERENT known customer -> reject unless exact reference matches!
      continue;
    }

    if (dayDelta === 0) {
      score += 17;
      reasons.push('نفس اليوم');
    } else if (dayDelta === 1) {
      score += 11;
      reasons.push('فارق يوم واحد');
    } else if (dayDelta === 2) {
      score += 6;
      reasons.push('فارق يومين');
    } else if (dayDelta <= 4) {
      score += 2;
    }

    const receiptMethodFam = classifyMethodFamily(
      `${transfer?.method || ''} ${transfer?.channel || ''} ${receipt.vision?.detectedMethod || ''} ${receipt.vision?.detectedChannel || ''}`
    );
    if (queryMethodFam && receiptMethodFam) {
      if (queryMethodFam === receiptMethodFam) {
        score += 6;
      } else if (!hasExactRefMatch) {
        // Different channel family (e.g. vodafone vs bank): small penalty so matching channel always wins
        score -= 8;
      }
    }

    // Require strong evidence (>= 55 for candidate, >= 65 for confident auto-match)
    if (score < 55) continue;

    scored.push({
      auditId: receipt.id,
      score: Math.min(100, score),
      matchReasons: reasons,
      date: isoDate || receipt.date || '',
      time: transfer?.message_time || receipt.time || '',
      mimeType: receipt.mime_type || 'image/jpeg',
      storagePath: receipt.storage_path,
      referenceNumber: refNum,
      visionAmount: visionAmt,
      transferAmount: transferAmt || textAmt,
      customerName: explicitReceiptCustomer,
      senderName: transfer?.sender_name || receipt.sender_name || '',
      channel: transfer?.channel || receipt.vision?.detectedChannel || '',
      method: transfer?.method || receipt.vision?.detectedMethod || '',
      senderAccount: receipt.vision?.senderAccount || '',
      recipientAccount: receipt.vision?.recipientAccount || '',
      receiptDateTime: receipt.vision?.receiptDateTime || '',
      summary: receipt.vision?.summary || '',
      auditStatus: receipt.audit_status || 'pending',
    });
  }

  scored.sort((a, b) => b.score - a.score);
  const topCandidates = scored.slice(0, maxCandidates);
  // Confident auto-match requires score >= 65 (e.g. exact amount + same day, or exact amount + customer name)
  const bestMatch = topCandidates.length > 0 && topCandidates[0].score >= 65 ? topCandidates[0] : null;

  return {
    collectionId: query.id,
    bestMatch,
    candidates: topCandidates,
  };
}

export function matchCollectionsBatchToReceipts(
  collections: ErpCollectionLookupQuery[],
  receipts: BotReceiptAudit[],
  transfers: BotTransfer[],
  aliases?: Record<string, CustomerAliasEntry>
): Record<string, { auditId: string; score: number; referenceNumber: string; channel: string; date: string; visionAmount: number }> {
  const enriched = buildEnrichedReceipts(receipts, transfers);
  const matches: Record<
    string,
    { auditId: string; score: number; referenceNumber: string; channel: string; date: string; visionAmount: number }
  > = {};

  for (const col of collections || []) {
    if (!col || !col.id) continue;
    const res = scoreCollectionAgainstEnriched(col, enriched, aliases, { maxDayWindow: 3, maxCandidates: 2 });
    if (res.bestMatch) {
      matches[col.id] = {
        auditId: res.bestMatch.auditId,
        score: res.bestMatch.score,
        referenceNumber: res.bestMatch.referenceNumber,
        channel: res.bestMatch.channel || res.bestMatch.method,
        date: res.bestMatch.date,
        visionAmount: res.bestMatch.visionAmount || res.bestMatch.transferAmount,
      };
    }
  }

  return matches;
}
