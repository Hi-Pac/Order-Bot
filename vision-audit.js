const fs = require('fs');
const path = require('path');
const storage = require('./storage');

const GEMINI_MODEL = process.env.GEMINI_VISION_MODEL || 'gemini-3.5-flash-lite';

function loadKeyFromDotEnv() {
  try {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return '';
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^\s*GEMINI_API_KEY\s*=\s*(.+)\s*$/);
      if (m) return m[1].trim().replace(/^["']|["']$/g, '');
    }
  } catch (e) {}
  return '';
}

function getApiKey() {
  return (process.env.GEMINI_API_KEY || loadKeyFromDotEnv() || '').trim();
}

function isConfigured() {
  return Boolean(getApiKey());
}

const SYSTEM_PROMPT = `أنت مدقق مالي خبير متخصص في قراءة إيصالات التحويلات المصرية (إنستاباي InstaPay، فودافون كاش / محافظ إلكترونية، والتحويلات/الإيداعات البنكية).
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

async function analyzeReceiptImage(imageBuffer, mimeType = 'image/jpeg', captionHint = '') {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY غير مضبوط في ملف .env');
  }
  if (!imageBuffer || !imageBuffer.length) {
    throw new Error('صورة الإيصال فارغة');
  }

  const base64Data = imageBuffer.toString('base64');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const promptText = captionHint
    ? `${SYSTEM_PROMPT}\n\nملاحظة/نص مرفق من الموظف مع الصورة (للاسترشاد فقط ولا تعتمد عليه إذا خالف الصورة): "${captionHint}"`
    : SYSTEM_PROMPT;

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { text: promptText },
            { inlineData: { mimeType, data: base64Data } }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json'
      }
    })
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Gemini API HTTP ${response.status}: ${errText.slice(0, 200)}`);
  }

  const json = await response.json();
  const rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  if (!rawText) {
    throw new Error('لم يُرجع Gemini أي استجابة');
  }

  const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  const parsed = JSON.parse(cleaned);
  parsed.amount = Number(parsed.amount) || 0;
  parsed.confidence = Number(parsed.confidence) || 0;
  parsed.referenceNumber = String(parsed.referenceNumber || '').trim();
  return parsed;
}

function normalizeMethodGroup(m = '') {
  const s = String(m).toLowerCase();
  if (s.includes('انستا') || s.includes('instapay') || s.includes('ip')) return 'instapay';
  if (s.includes('فودافون') || s.includes('محفظ') || s.includes('كاش') || s.includes('wallet')) return 'wallet';
  if (s.includes('بنك') || s.includes('ايداع') || s.includes('إيداع') || s.includes('bank')) return 'bank';
  return 'other';
}

function compareReceiptWithText(vision, textData = {}, existingRefAudit = null) {
  const issues = [];
  if (!vision || !vision.isReceipt) {
    return { auditStatus: 'not_receipt', issues: ['الصورة ليست إيصال تحويل مالي'] };
  }

  // 1. Duplicate reference check
  if (existingRefAudit && vision.referenceNumber) {
    issues.push(`إيصال مكرر! نفس الرقم المرجعي (${vision.referenceNumber}) مسجل مسبقاً بتاريخ ${existingRefAudit.date}`);
  }

  const vAmt = Number(vision.amount) || 0;
  const tAmt = Number(textData.amount) || 0;

  // If employee sent bare image or short caption without amount
  if (!tAmt && vAmt > 0) {
    issues.push(`صورة إيصال بدون مبلغ نصي (قرأ Gemini مبلغ ${vAmt.toLocaleString('en-US')} ج.م)`);
    return {
      auditStatus: existingRefAudit ? 'duplicate' : 'bare_extracted',
      issues
    };
  }

  // 2. Amount mismatch (> 10 EGP tolerance)
  if (vAmt > 0 && tAmt > 0 && Math.abs(vAmt - tAmt) > 10) {
    const diff = Math.round((tAmt - vAmt) * 100) / 100;
    issues.push(`اختلاف المبلغ: الموظف كتب ${tAmt.toLocaleString('en-US')} ج.م بينما الإيصال ${vAmt.toLocaleString('en-US')} ج.م (الفرق ${diff} ج.م)`);
  }

  // 3. Method mismatch (e.g. employee wrote فودافون while receipt is إنستاباي)
  const vMethod = normalizeMethodGroup(vision.detectedMethod);
  const tMethod = normalizeMethodGroup(textData.method || textData.channel);
  // Note: InstaPay to/from bank account is often labeled "بنكي" or "انستاباي" by employees, so only flag wallet vs instapay/bank!
  if (vMethod !== 'other' && tMethod !== 'other') {
    const isWalletVsNonWallet = (vMethod === 'wallet' && tMethod !== 'wallet') || (vMethod !== 'wallet' && tMethod === 'wallet');
    if (isWalletVsNonWallet) {
      issues.push(`اختلاف طريقة الدفع: الموظف كتب "${textData.method || '-'}" بينما الإيصال "${vision.detectedMethod}"`);
    }
  }

  // 4. Vodafone 1 vs Vodafone 2 mismatch
  const vChan = String(vision.detectedChannel || '');
  const tChan = String(textData.recipient || textData.channel || '');
  if ((vChan === 'فودافون 1' && tChan.includes('2')) || (vChan === 'فودافون 2' && tChan.includes('1'))) {
    issues.push(`اختلاف رقم المحفظة: الإيصال على ${vChan} والموظف كتب ${tChan}`);
  }

  if (existingRefAudit) {
    return { auditStatus: 'duplicate', issues };
  }
  if (issues.length > 0) {
    return { auditStatus: 'mismatch', issues };
  }
  return { auditStatus: 'matched', issues: [] };
}

module.exports = {
  isConfigured,
  analyzeReceiptImage,
  compareReceiptWithText
};
