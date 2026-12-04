import { env, isGeminiConfigured } from '../config/env';
import { sendReceiptAuditTelegramAlert } from '../lib/notifier';
import { db } from '../repositories/db';
import { BotReceiptAudit, ReceiptVisionResult } from '../types/models';

const VISION_SYSTEM_PROMPT = `أنت مدقق مالي خبير متخصص في قراءة إيصالات التحويلات المصرية (إنستاباي InstaPay، فودافون كاش / محافظ إلكترونية، والتحويلات/الإيداعات البنكية).
استخرج البيانات التالية من صورة الإيصال وأرجعها بصيغة JSON فقط بدون أي نص إضافي أو markdown:

القواعد الثابتة للشركة:
1. محافظ المكتب الرسمية هي:
   - "01015013929" => فودافون 1
   - "01010632760" => فودافون 2
2. حسابات "أ/ محمد عادل" (أرقام 01007700721 / 01019800238 أو اسم محمد عادل / adel): ميز بين هل استلم ("in") أو أرسل ("out")، وهل عبر "فودافون كاش" أم "إنستاباي".
3. حسابات "أ/ محمد أبو العز" (رقم 01099009123 أو aboelezz / أبو العز): ميز بين هل استلم ("in") أو أرسل ("out")، وهل عبر "فودافون كاش" أم "إنستاباي".
4. "المصنع" (الحرمين / يحيى / حسابات المصنع البنكية مثل 3783070716011300012): المصنع لا يرسل لنا أموالاً أبداً، نحن فقط نرسل له ("out")، وميز هل تم الإرسال عبر "فودافون كاش" أم "إنستاباي / تحويل بنكي".

أرجع JSON بهذه البنية الدقيقة:
{
  "isReceipt": true,
  "receiptType": "instapay | vodafone_cash | bank_transfer | other",
  "direction": "in | out | unknown",
  "amount": 0,
  "currency": "EGP",
  "referenceNumber": "",
  "receiptDateTime": "",
  "senderAccount": "",
  "recipientAccount": "",
  "detectedChannel": "فودافون 1 | فودافون 2 | أ/ محمد عادل | أ/ محمد أبو العز | المصنع | غير محدد",
  "detectedMethod": "إنستاباي | فودافون كاش | تحويل بنكي | أخرى",
  "confidence": 0.95,
  "summary": "ملخص عربي قصير للحركة"
}`;

export async function analyzeReceiptImage(
  imageBuffer: Buffer,
  mimeType = 'image/jpeg',
  captionHint = ''
): Promise<ReceiptVisionResult> {
  if (!isGeminiConfigured()) {
    throw new Error('GEMINI_API_KEY غير مضبوط في .env');
  }
  if (!imageBuffer || !imageBuffer.length) {
    throw new Error('صورة الإيصال فارغة');
  }

  const base64Data = imageBuffer.toString('base64');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_VISION_MODEL}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

  const promptText = captionHint
    ? `${VISION_SYSTEM_PROMPT}\n\nملاحظة/نص مرفق من الموظف مع الصورة (للاسترشاد فقط ولا تعتمد عليه إذا خالف الصورة): "${captionHint}"`
    : VISION_SYSTEM_PROMPT;

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          parts: [{ text: promptText }, { inlineData: { mimeType, data: base64Data } }],
        },
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Gemini API HTTP ${response.status}: ${errText.slice(0, 200)}`);
  }

  const json = (await response.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const rawText = json.candidates?.[0]?.content?.parts?.[0]?.text || '';
  if (!rawText) throw new Error('لم يُرجع Gemini أي استجابة');

  const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  const parsed = JSON.parse(cleaned) as Partial<ReceiptVisionResult>;

  return {
    isReceipt: Boolean(parsed.isReceipt),
    receiptType: String(parsed.receiptType || 'other'),
    direction: String(parsed.direction || 'unknown'),
    amount: Number(parsed.amount) || 0,
    currency: String(parsed.currency || 'EGP'),
    referenceNumber: String(parsed.referenceNumber || '').trim(),
    receiptDateTime: String(parsed.receiptDateTime || ''),
    senderAccount: String(parsed.senderAccount || ''),
    recipientAccount: String(parsed.recipientAccount || ''),
    detectedChannel: String(parsed.detectedChannel || 'غير محدد'),
    detectedMethod: String(parsed.detectedMethod || 'أخرى'),
    confidence: Number(parsed.confidence) || 0,
    summary: String(parsed.summary || ''),
  };
}

function normalizeMethodGroup(m = ''): 'instapay' | 'wallet' | 'bank' | 'other' {
  const s = String(m).toLowerCase();
  if (s.includes('انستا') || s.includes('instapay') || s.includes('ip')) return 'instapay';
  if (s.includes('فودافون') || s.includes('محفظ') || s.includes('كاش') || s.includes('wallet')) return 'wallet';
  if (s.includes('بنك') || s.includes('ايداع') || s.includes('إيداع') || s.includes('bank')) return 'bank';
  return 'other';
}

export function compareReceiptWithText(
  vision: ReceiptVisionResult,
  textData: { amount?: number; method?: string; channel?: string; recipient?: string; recordType?: string } = {},
  existingRefAudit: BotReceiptAudit | null = null
): { auditStatus: string; issues: string[] } {
  const issues: string[] = [];
  if (!vision || !vision.isReceipt) {
    return { auditStatus: 'not_receipt', issues: ['الصورة ليست إيصال تحويل مالي'] };
  }

  if (existingRefAudit && vision.referenceNumber) {
    issues.push(`إيصال مكرر! نفس الرقم المرجعي (${vision.referenceNumber}) مسجل مسبقاً بتاريخ ${existingRefAudit.date}`);
  }

  const vAmt = Number(vision.amount) || 0;
  const tAmt = Number(textData.amount) || 0;

  if (!tAmt && vAmt > 0) {
    issues.push(`صورة إيصال بدون مبلغ نصي (قرأ Gemini مبلغ ${vAmt.toLocaleString('en-US')} ج.م)`);
    return { auditStatus: existingRefAudit ? 'duplicate' : 'bare_extracted', issues };
  }

  if (vAmt > 0 && tAmt > 0 && Math.abs(vAmt - tAmt) > 10) {
    const diff = Math.round((tAmt - vAmt) * 100) / 100;
    issues.push(
      `اختلاف المبلغ: الموظف كتب ${tAmt.toLocaleString('en-US')} ج.م بينما الإيصال ${vAmt.toLocaleString('en-US')} ج.م (الفرق ${diff} ج.م)`
    );
  }

  const vMethod = normalizeMethodGroup(vision.detectedMethod);
  const tMethod = normalizeMethodGroup(textData.method || textData.channel);
  if (vMethod !== 'other' && tMethod !== 'other') {
    const isWalletVsNonWallet = (vMethod === 'wallet' && tMethod !== 'wallet') || (vMethod !== 'wallet' && tMethod === 'wallet');
    if (isWalletVsNonWallet) {
      issues.push(`اختلاف طريقة الدفع: الموظف كتب "${textData.method || '-'}" بينما الإيصال "${vision.detectedMethod}"`);
    }
  }

  // Full channel & recipient verification (فودافون 1/2، أبو العز، عادل، المصنع)
  const vChan = String(vision.detectedChannel || '').trim();
  const tChan = String(textData.recipient || textData.channel || '').trim();
  if (vChan && vChan !== 'غير محدد' && tChan) {
    if ((vChan === 'فودافون 1' && tChan.includes('2')) || (vChan === 'فودافون 2' && tChan.includes('1'))) {
      issues.push(`اختلاف رقم المحفظة: الإيصال على ${vChan} والموظف كتب ${tChan}`);
    } else if (vChan.includes('عادل') && (tChan.includes('أبو العز') || tChan.includes('ابو العز') || tChan.includes('فودافون 1') || tChan.includes('فودافون 2'))) {
      issues.push(`اختلاف الحساب المستلم: الإيصال على "${vChan}" والموظف كتب "${tChan}"`);
    } else if (vChan.includes('أبو العز') && (tChan.includes('عادل') || tChan.includes('فودافون 1') || tChan.includes('فودافون 2'))) {
      issues.push(`اختلاف الحساب المستلم: الإيصال على "${vChan}" والموظف كتب "${tChan}"`);
    } else if ((vChan === 'فودافون 1' || vChan === 'فودافون 2') && (tChan.includes('عادل') || tChan.includes('أبو العز') || tChan.includes('ابو العز'))) {
      issues.push(`اختلاف الحساب المستلم: الإيصال على "${vChan}" (محفظة المكتب) والموظف كتب "${tChan}"`);
    }
  }

  // Direction sanity check (incoming transfer vs outgoing factory/outflow)
  if (textData.recordType === 'transfer' && vision.direction === 'out' && vChan === 'المصنع') {
    issues.push('اتجاه الإيصال (صادر للمصنع) لكن الحركة مسجلة كتحويل وارد من عميل — يرجى التحقق');
  } else if (textData.recordType === 'outflow' && vision.direction === 'in') {
    issues.push('اتجاه الإيصال (وارد) لكن الحركة مسجلة كمنصرف صادر — يرجى التحقق');
  }

  if (existingRefAudit) return { auditStatus: 'duplicate', issues };
  if (issues.length > 0) return { auditStatus: 'mismatch', issues };
  return { auditStatus: 'matched', issues: [] };
}

export async function runVisionAuditPipeline(params: {
  buffer: Buffer;
  mimeType: string;
  msgId?: string;
  linkedRecordId?: string;
  linkedRecordType?: string;
  senderName?: string;
  date?: string;
  time?: string;
  captionHint?: string;
  textData?: { amount?: number; method?: string; channel?: string; recipient?: string; customerName?: string };
}): Promise<BotReceiptAudit> {
  const storagePath = await db.uploadReceiptToStorage(params.msgId || `manual-${Date.now()}`, params.buffer, params.mimeType);
  const vision = await analyzeReceiptImage(params.buffer, params.mimeType, params.captionHint || '');
  const existingRef = vision.referenceNumber ? await db.findReceiptAuditByRef(vision.referenceNumber) : null;
  const comparison = compareReceiptWithText(
    vision,
    { ...(params.textData || {}), recordType: params.linkedRecordType },
    existingRef
  );

  const savedAudit = await db.saveReceiptAudit({
    whatsapp_msg_id: params.msgId || null,
    linked_record_id: params.linkedRecordId || '',
    linked_record_type: params.linkedRecordType || 'manual_test',
    date: params.date,
    time: params.time,
    sender_name: params.senderName || '',
    storage_path: storagePath,
    mime_type: params.mimeType,
    reference_number: vision.referenceNumber,
    text_data: (params.textData || {}) as Record<string, unknown>,
    vision,
    audit_status: comparison.auditStatus,
    issues: comparison.issues,
  });

  // Immediately alert admin privately on Telegram if receipt has mismatch / duplicate / bare image
  if (savedAudit.audit_status !== 'matched' && savedAudit.audit_status !== 'not_receipt') {
    void sendReceiptAuditTelegramAlert(savedAudit);
  }

  return savedAudit;
}

export async function applyReceiptAuditAmount(auditId: string): Promise<{
  audit: BotReceiptAudit;
  updatedRecordType: string;
  updatedRecordId: string;
  appliedAmount: number;
}> {
  const audit = await db.getReceiptAuditById(auditId);
  if (!audit) throw new Error('سجل تدقيق الإيصال غير موجود');
  const vAmount = Number(audit.vision?.amount || 0);
  if (!vAmount || vAmount <= 0) throw new Error('لم يتم استخراج مبلغ صالح من الإيصال');
  if (!audit.linked_record_id || !audit.linked_record_type) {
    throw new Error('هذا الإيصال غير مرتبط بسجل تحويل أو منصرف');
  }

  if (audit.linked_record_type === 'transfer') {
    await db.updateTransfer(audit.linked_record_id, { amount: vAmount, is_edited: true });
  } else if (audit.linked_record_type === 'outflow') {
    await db.updateOutflow(audit.linked_record_id, { amount: vAmount, is_edited: true });
  } else {
    throw new Error(`نوع السجل المرتبط (${audit.linked_record_type}) لا يدعم التحديث التلقائي`);
  }

  const updatedAudit = await db.updateReceiptAudit(auditId, {
    resolved: true,
    audit_status: 'matched',
    resolved_note: `تم اعتماد مبلغ الإيصال (${vAmount} ج.م) وتحديث السجل ${audit.linked_record_id}`,
  });

  return {
    audit: updatedAudit || audit,
    updatedRecordType: audit.linked_record_type,
    updatedRecordId: audit.linked_record_id,
    appliedAmount: vAmount,
  };
}
