import { isGeminiConfigured } from '../config/env';
import { logger } from '../lib/logger';
import { sendRecordEditTelegramAlert } from '../lib/notifier';
import { backgroundQueue } from '../lib/queue';
import { parseTransferWithAiFallback } from '../parsers/ai-fallback';
import {
  isChatterMessage,
  isSummaryTransferMessage,
  parseFactoryOutflow,
  parseLegacyTransfer,
  parseQuickTransferCommand,
  parseUnifiedTransfer,
} from '../parsers/transfer-parser';
import { db } from '../repositories/db';
import { requestEmployeeWarningApproval } from '../services/hitl-approval';
import { analyzeReceiptImage, runVisionAuditPipeline } from '../services/vision-audit';
import { BotSettings } from '../types/models';
import { ReplyFn } from './order-handler';

export interface MediaDownloadPayload {
  downloadBuffer: () => Promise<Buffer | null>;
  mimeType: string;
  msgId: string;
}

export interface TransferMessageContext {
  body: string;
  sender: string;
  contactName: string;
  groupId: string;
  groupName: string;
  msgId: string;
  messageTsIso: string;
  messageDate: string;
  messageTime: string;
  hasMedia: boolean;
  mediaPayload: MediaDownloadPayload | null;
  extraMediaPayloads?: MediaDownloadPayload[];
  quotedStanzaId?: string;
  quotedText?: string;
  isHistory: boolean;
  enableTransfersReplies: boolean;
  settings: BotSettings;
  reply: ReplyFn;
}

export function isTransfersBotNotice(body: string): boolean {
  return (
    body.startsWith('✅') ||
    body.startsWith('⚠️') ||
    body.startsWith('[نظام') ||
    body.includes('كود الحركة:') ||
    body.includes('كود التحويل:') ||
    body.includes('تم تسجيل التحويل') ||
    body.includes('تم تسجيل المنصرف')
  );
}

function enqueueVisionAudits(
  primary: MediaDownloadPayload | null,
  extras: MediaDownloadPayload[] | undefined,
  meta: {
    linkedRecordId: string;
    linkedRecordType: string;
    senderName: string;
    date: string;
    time: string;
    captionHint: string;
    textData: { amount?: number; method?: string; channel?: string; recipient?: string; customerName?: string };
  }
): void {
  const list: MediaDownloadPayload[] = [];
  if (primary) list.push(primary);
  if (Array.isArray(extras)) {
    for (const ex of extras) {
      if (ex && !list.some((x) => x.msgId && x.msgId === ex.msgId)) list.push(ex);
    }
  }
  if (!list.length || !isGeminiConfigured()) return;
  for (const media of list) {
    backgroundQueue.enqueue(`vision:${meta.linkedRecordType}:${meta.linkedRecordId || media.msgId}:${media.msgId}`, async () => {
      const buffer = await media.downloadBuffer();
      if (!buffer || !buffer.length) return;
      const saved = await runVisionAuditPipeline({
        buffer,
        mimeType: media.mimeType,
        msgId: media.msgId,
        ...meta,
      });
      logger.info(
        { auditId: saved.id, status: saved.audit_status, amount: saved.vision?.amount },
        'Completed async Gemini Vision receipt audit'
      );
    });
  }
}

function resolveOutflowChannelAndType(
  parsed: ReturnType<typeof parseUnifiedTransfer>,
  contactName: string,
  sender: string,
  body: string
): { finalChannel: string; finalType: string } {
  let finalChannel = parsed.channel || parsed.method;
  const sCheck = `${contactName} ${sender} ${parsed.statement} ${body}`.toLowerCase();
  if (sCheck.includes('aboelezz') || sCheck.includes('ابوالعز') || sCheck.includes('أبو العز') || sCheck.includes('01099009123')) {
    finalChannel = 'أ/ محمد أبو العز';
  } else if (
    sCheck.includes('adel') ||
    sCheck.includes('عادل') ||
    sCheck.includes('01007700721') ||
    sCheck.includes('01019800238')
  ) {
    finalChannel = 'أ/ محمد عادل';
  }

  const textSrc = parsed.statement || body;
  const finalType = finalChannel.includes('أبو العز')
    ? 'تحويل للمصنع من أ/ محمد أبو العز'
    : finalChannel.includes('عادل')
      ? 'تحويل للمصنع من أ/ محمد عادل'
      : /اكرام|إكرام/i.test(textSrc)
        ? 'إكرامية سائق / مندوب'
        : /مرتجع/i.test(textSrc)
          ? 'حق مرتجع عميل'
          : /نقدي\s*المكتب/i.test(textSrc)
            ? 'سحب كاش لخزينة المكتب (نقدي المكتب)'
            : (parsed.beneficiary || '').includes('مصنع')
              ? 'تحويل فودافون كاش للمصنع'
              : `صادر (${parsed.method})`;

  return { finalChannel, finalType };
}

export async function handleTransferGroupMessage(ctx: TransferMessageContext): Promise<void> {
  if (ctx.settings.enable_transfers_processing === false) return;
  if (isTransfersBotNotice(ctx.body)) return;
  if (isSummaryTransferMessage(ctx.body)) return;
  if (isChatterMessage(ctx.body)) return;

  // Quick Edit / Cancel Reply Commands (STRICT: MUST Reply/Quote original transfer or Bot confirmation!)
  const quickCmd = parseQuickTransferCommand(ctx.body);
  if (quickCmd && !ctx.isHistory) {
    let targetTrf = null as Awaited<ReturnType<typeof db.getTransferById>>;
    let targetOut = null as Awaited<ReturnType<typeof db.getOutflowById>>;

    if (ctx.quotedText) {
      const mIn = ctx.quotedText.match(/IN-[A-Z0-9-]+/);
      const mOut = ctx.quotedText.match(/OUT-[A-Z0-9-]+/);
      if (mIn) targetTrf = await db.getTransferById(mIn[0]);
      else if (mOut) targetOut = await db.getOutflowById(mOut[0]);
    }
    if (!targetTrf && !targetOut && ctx.quotedStanzaId) {
      targetTrf = await db.findTransferByMessageId(ctx.quotedStanzaId);
      if (!targetTrf) targetOut = await db.findOutflowByMessageId(ctx.quotedStanzaId);
    }

    if (!targetTrf && !targetOut) {
      if (ctx.enableTransfersReplies) {
        const guidance =
          `⚠️ *تنبيه: لم يتم تنفيذ التعديل/الإلغاء*\n` +
          `━━━━━━━━━━━━━━━━━\n` +
          `📌 لتعديل أو إلغاء أي تحويل بدقة، يُرجى عمل *رد (Reply)* على رسالة التحويل الأصلية أو على رسالة تأكيد البوت ثم كتابة التعديل (مثال: \`تعديل 540\` أو \`إلغاء\`).`;
        await requestEmployeeWarningApproval({
          kind: 'edit_missing_reply_warning',
          groupId: ctx.groupId,
          groupName: ctx.groupName || 'تحويلات وسط الدلتا',
          senderName: ctx.contactName || ctx.sender,
          originalMsgId: ctx.msgId || '',
          rawMessage: ctx.body,
          detectedReason: 'أمر تعديل/إلغاء تحويل بدون عمل Reply على رسالة التحويل أو رد البوت',
          proposedReply: guidance,
          sendDirectly: async () => {
            await ctx.reply(guidance);
          },
        });
      }
      return;
    }

    const editTimeAr = new Date().toLocaleTimeString('ar-EG', {
      timeZone: 'Africa/Cairo',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });

    if (targetTrf) {
      const history = [...(targetTrf.edit_history || []), { time: editTimeAr, new: ctx.body }];
      if (quickCmd.type === 'cancel') {
        await db.updateTransfer(targetTrf.id, {
          status: 'ملغي',
          is_edited: true,
          edited_at: editTimeAr,
          edit_history: history,
        });
        if (ctx.enableTransfersReplies) {
          await ctx.reply(
            `🚫 *تم إلغاء التحويل*\n━━━━━━━━━━━━━━━━━\n📌 *الكود:* \`${targetTrf.id}\`\n👤 *الراسل:* ${targetTrf.customer_name}\n💰 *المبلغ:* ${Number(targetTrf.amount).toLocaleString('ar-EG')} ج.م`
          );
        }
        void sendRecordEditTelegramAlert({
          recordType: 'transfer',
          recordId: targetTrf.id,
          customerName: targetTrf.customer_name,
          senderName: ctx.contactName || ctx.sender,
          groupName: ctx.groupName || 'تحويلات وسط الدلتا',
          actionLabel: '🚫 <b>إلغاء تحويل بواسطة موظف</b>',
          changes: [`الحالة: ${targetTrf.status} ← ملغي`, `المبلغ: ${Number(targetTrf.amount).toLocaleString('en-US')} ج.م`],
        });
        return;
      }

      const changes: string[] = [];
      const patch: Record<string, unknown> = {
        is_edited: true,
        edited_at: editTimeAr,
        edit_history: history,
      };
      if (quickCmd.amount && quickCmd.amount !== Number(targetTrf.amount)) {
        changes.push(`المبلغ: ${Number(targetTrf.amount).toLocaleString('en-US')} ← ${quickCmd.amount.toLocaleString('en-US')} ج.م`);
        patch.amount = quickCmd.amount;
      }
      if (quickCmd.customerName && quickCmd.customerName !== targetTrf.customer_name) {
        changes.push(`العميل: ${targetTrf.customer_name} ← ${quickCmd.customerName}`);
        patch.customer_name = quickCmd.customerName;
      }
      if (quickCmd.method && quickCmd.method !== targetTrf.method) {
        changes.push(`طريقة الدفع: ${targetTrf.method} ← ${quickCmd.method}`);
        patch.method = quickCmd.method;
        if (quickCmd.methodKey) patch.method_key = quickCmd.methodKey;
      }
      if (quickCmd.recipient && quickCmd.recipient !== targetTrf.recipient) {
        changes.push(`المستلم: ${targetTrf.recipient} ← ${quickCmd.recipient}`);
        patch.recipient = quickCmd.recipient;
        if (quickCmd.channel) patch.channel = quickCmd.channel;
        if (quickCmd.accountType) patch.account_type = quickCmd.accountType;
      }

      const updated = await db.updateTransfer(targetTrf.id, patch);
      if (updated && ctx.enableTransfersReplies) {
        await ctx.reply(
          `✏️ *تم تعديل التحويل بنجاح*\n` +
            `━━━━━━━━━━━━━━━━━\n` +
            `📌 *الكود:* \`${updated.id}\`\n` +
            `👤 *الراسل:* ${updated.customer_name}\n` +
            (changes.length ? changes.map((c) => `🔄 ${c}`).join('\n') : `💰 *المبلغ:* ${Number(updated.amount).toLocaleString('ar-EG')} ج.م`)
        );
      }
      void sendRecordEditTelegramAlert({
        recordType: 'transfer',
        recordId: targetTrf.id,
        customerName: (patch.customer_name as string) || targetTrf.customer_name,
        senderName: ctx.contactName || ctx.sender,
        groupName: ctx.groupName || 'تحويلات وسط الدلتا',
        changes: changes.length ? changes : [`تحديث: ${ctx.body}`],
      });
      return;
    }

    if (targetOut) {
      const history = [...(targetOut.edit_history || []), { time: editTimeAr, new: ctx.body }];
      if (quickCmd.type === 'cancel') {
        const existingNotes = (targetOut.notes || '').trim();
        const cancelledNotes = existingNotes.startsWith('[ملغي]') ? existingNotes : `[ملغي] ${existingNotes}`.trim();
        await db.updateOutflow(targetOut.id, {
          notes: cancelledNotes,
          is_edited: true,
          edited_at: editTimeAr,
          edit_history: history,
        });
        if (ctx.enableTransfersReplies) {
          await ctx.reply(`🚫 *تم إلغاء المنصرف*\n━━━━━━━━━━━━━━━━━\n📌 *الكود:* \`${targetOut.id}\`\n📤 *المستفيد:* ${targetOut.beneficiary}`);
        }
        void sendRecordEditTelegramAlert({
          recordType: 'outflow',
          recordId: targetOut.id,
          customerName: targetOut.beneficiary,
          senderName: ctx.contactName || ctx.sender,
          groupName: ctx.groupName || 'تحويلات وسط الدلتا',
          actionLabel: '🚫 <b>إلغاء منصرف بواسطة موظف</b>',
          changes: [`الحالة: معتمد ← ملغي`, `المبلغ: ${Number(targetOut.amount).toLocaleString('en-US')} ج.م (تم استبعاده من الرصيد)`],
        });
        return;
      }

      const changes: string[] = [];
      const patch: Record<string, unknown> = {
        is_edited: true,
        edited_at: editTimeAr,
        edit_history: history,
      };
      if (quickCmd.amount && quickCmd.amount !== Number(targetOut.amount)) {
        changes.push(`المبلغ: ${Number(targetOut.amount).toLocaleString('en-US')} ← ${quickCmd.amount.toLocaleString('en-US')} ج.م`);
        patch.amount = quickCmd.amount;
      }
      if (quickCmd.channel && quickCmd.channel !== targetOut.channel) {
        changes.push(`القناة: ${targetOut.channel} ← ${quickCmd.channel}`);
        patch.channel = quickCmd.channel;
      }
      const updated = await db.updateOutflow(targetOut.id, patch);
      if (updated && ctx.enableTransfersReplies) {
        await ctx.reply(
          `✏️ *تم تعديل المنصرف بنجاح*\n━━━━━━━━━━━━━━━━━\n📌 *الكود:* \`${updated.id}\`\n📤 *المستفيد:* ${updated.beneficiary}\n` +
            (changes.length ? changes.map((c) => `🔄 ${c}`).join('\n') : `💰 *المبلغ:* ${Number(updated.amount).toLocaleString('ar-EG')} ج.م`)
        );
      }
      void sendRecordEditTelegramAlert({
        recordType: 'outflow',
        recordId: targetOut.id,
        customerName: targetOut.beneficiary,
        senderName: ctx.contactName || ctx.sender,
        groupName: ctx.groupName || 'تحويلات وسط الدلتا',
        changes: changes.length ? changes : [`تحديث: ${ctx.body}`],
      });
      return;
    }
  }

  if (ctx.msgId) {
    const [existingTrf, existingOut] = await Promise.all([
      db.findTransferByMessageId(ctx.msgId),
      db.findOutflowByMessageId(ctx.msgId),
    ]);
    if (existingTrf || existingOut) return;
  }

  const parsed = parseUnifiedTransfer(ctx.body);
  // Layer 1.5 Vision Amount Recovery: If employee attached a receipt image and ONLY forgot to type the amount!
  if (
    !parsed.isValid &&
    !ctx.isHistory &&
    ctx.hasMedia &&
    ctx.mediaPayload &&
    parsed.missing.length === 1 &&
    parsed.missing[0] === 'المبلغ'
  ) {
    try {
      const imgBuf = await ctx.mediaPayload.downloadBuffer();
      const vision = imgBuf
        ? await analyzeReceiptImage(imgBuf, ctx.mediaPayload.mimeType, ctx.body)
        : null;
      if (vision && vision.isReceipt && vision.amount > 0 && vision.confidence >= 0.7) {
        parsed.amount = vision.amount;
        parsed.isValid = true;
        parsed.errors = [];
        parsed.missing = [];
        parsed.needsReview = true;
        parsed.notes = [
          ...(parsed.notes || []),
          `تم استخراج المبلغ (${vision.amount} ج.م) من صورة الإيصال تلقائياً`,
        ];
        logger.info(
          { customer: parsed.customerName, amount: vision.amount, confidence: vision.confidence },
          'Recovered missing transfer amount automatically from receipt image via Gemini Vision'
        );
      }
    } catch (err) {
      logger.warn({ err }, 'Vision amount recovery failed safely');
    }
  }
  // Layer 2 AI Fallback for free-form/shuffled transfers that still fail deterministic parsing
  if (!parsed.isValid && !ctx.isHistory && ctx.settings.enable_ai_order_fallback !== false) {
    const aiRes = await parseTransferWithAiFallback(ctx.body);
    if (aiRes && aiRes.amount > 0) {
      parsed.isValid = true;
      parsed.movementType = aiRes.movementType;
      parsed.isOutflow = aiRes.isOutflow;
      parsed.customerName = aiRes.customerName;
      parsed.sender = aiRes.customerName;
      parsed.amount = aiRes.amount;
      parsed.method = aiRes.method;
      parsed.methodKey = aiRes.methodKey;
      parsed.recipient = aiRes.recipient;
      parsed.beneficiary = aiRes.isOutflow ? aiRes.recipient : aiRes.recipient;
      parsed.channel = aiRes.channel;
      parsed.accountType = aiRes.accountType;
      parsed.statement = aiRes.statement;
      parsed.purpose = aiRes.statement;
      parsed.needsReview = aiRes.needsReview;
      parsed.errors = [];
      logger.info(
        { customer: aiRes.customerName, amount: aiRes.amount, confidence: aiRes.confidence },
        'Gemini AI parsed unstructured transfer message'
      );
    }
  }
  if (!parsed.isValid && ctx.isHistory && parsed.amount > 0 && (parsed.customerName || parsed.isOutflow)) {
    parsed.isValid = true;
    parsed.purpose = parsed.purpose || 'مزامنة صامتة';
    parsed.statement = parsed.statement || 'مزامنة صامتة';
    parsed.needsReview = true;
  }

  if (parsed.isValid) {
    if (parsed.isOutflow) {
      if (!parsed.amount || parsed.amount <= 0) return;
      // IMPORTANT: Only apply same-day amount+beneficiary dedup for history imports / messages without msgId!
      // Live Vodafone Cash outflows to Factory are routinely split into 20,000 + 20,000 + 10,000 minutes apart
      // with distinct WhatsApp message IDs (exact msgId dedup already ran above at line 322!).
      if (ctx.isHistory || !ctx.msgId) {
        const isDup = await db.hasRecentDuplicateOutflow(parsed.amount, parsed.beneficiary, ctx.messageTsIso);
        if (isDup) {
          logger.info({ amount: parsed.amount, beneficiary: parsed.beneficiary }, 'Ignored duplicate strict outflow');
          return;
        }
      }

      const { finalChannel, finalType } = resolveOutflowChannelAndType(parsed, ctx.contactName, ctx.sender, ctx.body);
      const saved = await db.saveOutflow({
        message_ts: ctx.messageTsIso,
        date: ctx.messageDate,
        time: ctx.messageTime,
        type: finalType,
        beneficiary: parsed.beneficiary || 'المصنع',
        amount: parsed.amount,
        channel: finalChannel,
        method_key: parsed.methodKey,
        method: parsed.method,
        sender: ctx.contactName || ctx.sender,
        whatsapp_msg_id: ctx.msgId || null,
        has_receipt: ctx.hasMedia,
        notes: parsed.statement || ctx.body,
      });

      if (!ctx.isHistory) {
        enqueueVisionAudits(ctx.mediaPayload, ctx.extraMediaPayloads, {
          linkedRecordId: saved.id,
          linkedRecordType: 'outflow',
          senderName: ctx.contactName,
          date: ctx.messageDate,
          time: ctx.messageTime,
          captionHint: ctx.body,
          textData: {
            amount: saved.amount,
            method: saved.method,
            channel: saved.channel,
            recipient: saved.beneficiary,
          },
        });
      }

      // Bug Fix: Respect enableTransfersReplies for outflows too!
      if (ctx.enableTransfersReplies) {
        let cleanMethod = parsed.method || saved.method || 'فودافون كاش';
        if (cleanMethod.includes('انستا') || saved.id.includes('-IP-')) cleanMethod = 'إنستاباي';
        else if (cleanMethod.includes('بنك') || saved.id.includes('-BNK-')) cleanMethod = 'تحويل بنكي';
        else if (cleanMethod.includes('نقد') || saved.id.includes('-CSH-')) cleanMethod = 'نقدي';
        else if (cleanMethod.includes('فودافون') || cleanMethod.includes('كاش')) cleanMethod = 'فودافون كاش';

        await ctx.reply(
          `✅ *تم تسجيل المنصرف بنجاح*\n` +
            `━━━━━━━━━━━━━━━━━\n` +
            `📌 *الكود:* ${saved.id}\n` +
            `📤 *المستفيد:* ${saved.beneficiary}\n` +
            `💰 *المبلغ:* ${Number(saved.amount).toLocaleString('ar-EG')} ج.م\n` +
            `💳 *طريقة الصرف:* ${cleanMethod}\n` +
            `📋 *البيان:* ${saved.notes || '-'}`
        );
      }
      return;
    }

    // Incoming Transfer -> Near-Duplicate Receipt Guard (Decision A3!)
    // If same customer already has a transfer within 10 minutes AND this new message has NO receipt image,
    // ask employee whether it's an edit or a 2nd payment missing its receipt (via Telegram HITL Gate)!
    if (!ctx.isHistory && !ctx.hasMedia && parsed.customerName) {
      const recentSameCust = await db.findRecentTransferByCustomer(parsed.customerName, ctx.messageTsIso, 10);
      if (recentSameCust && recentSameCust.whatsapp_msg_id !== ctx.msgId) {
        const clarifyText =
          `⚠️ *توضيح مطلوب: تحويل ثانٍ لنفس العميل خلال 10 دقائق بدون إيصال جديد*\n` +
          `━━━━━━━━━━━━━━━━━\n` +
          `👤 *العميل:* ${parsed.customerName}\n` +
          `📌 *التحويل السابق:* \`${recentSameCust.id}\` (${Number(recentSameCust.amount).toLocaleString('ar-EG')} ج.م)\n` +
          `💰 *المبلغ الجديد المرسل:* ${Number(parsed.amount).toLocaleString('ar-EG')} ج.م\n\n` +
          `• إذا كان هذا *تعديلاً* للتحويل السابق: يرجى عمل *رد (Reply)* على التحويل السابق وكتابة \`تعديل ${parsed.amount}\`.\n` +
          `• وإذا كان *دفعة ثانية منفصلة*: يرجى إرفاق *صورة إشعار التحويل الثاني* مع البيانات.`;

        await requestEmployeeWarningApproval({
          kind: 'near_duplicate_transfer',
          groupId: ctx.groupId,
          groupName: ctx.groupName || 'تحويلات وسط الدلتا',
          senderName: ctx.contactName || ctx.sender,
          originalMsgId: ctx.msgId || '',
          rawMessage: ctx.body,
          detectedReason: `تم إرسال تحويل جديد للعميل "${parsed.customerName}" (${parsed.amount} ج.م) خلال 10 دقائق من التحويل السابق ${recentSameCust.id} (${recentSameCust.amount} ج.م) بدون صورة إيصال ثانٍ`,
          proposedReply: clarifyText,
          sendDirectly: async () => {
            if (ctx.enableTransfersReplies) await ctx.reply(clarifyText);
          },
        });
        return;
      }
    }

    // Incoming Transfer
    const saved = await db.saveTransfer({
      message_ts: ctx.messageTsIso,
      message_date: ctx.messageDate,
      message_time: ctx.messageTime,
      sender: ctx.sender,
      sender_name: ctx.contactName,
      group_id: ctx.groupId,
      group_name: ctx.groupName,
      customer_name: parsed.customerName,
      amount: parsed.amount,
      method: parsed.method,
      method_key: parsed.methodKey,
      recipient: parsed.recipient,
      account_type: parsed.accountType,
      channel: parsed.channel,
      purpose: parsed.purpose,
      raw_text: ctx.body,
      whatsapp_msg_id: ctx.msgId || null,
      has_media: ctx.hasMedia,
      notes: parsed.notes,
      needs_review: Boolean(parsed.needsReview),
      status: 'معتمد',
    });

    if (!ctx.isHistory) {
      enqueueVisionAudits(ctx.mediaPayload, ctx.extraMediaPayloads, {
        linkedRecordId: saved.id,
        linkedRecordType: 'transfer',
        senderName: ctx.contactName,
        date: ctx.messageDate,
        time: ctx.messageTime,
        captionHint: ctx.body,
        textData: {
          amount: saved.amount,
          method: saved.method,
          recipient: saved.recipient,
          customerName: saved.customer_name,
        },
      });
    }

    if (ctx.enableTransfersReplies) {
      let cleanMethod = parsed.method || saved.method || 'فودافون كاش';
      if (cleanMethod.includes('انستا') || saved.id.includes('-IP-')) cleanMethod = 'إنستاباي';
      else if (cleanMethod.includes('بنك') || saved.id.includes('-BNK-')) cleanMethod = 'تحويل بنكي';
      else if (cleanMethod.includes('نقد') || saved.id.includes('-CSH-')) cleanMethod = 'نقدي';
      else if (cleanMethod.includes('فودافون') || cleanMethod.includes('كاش')) cleanMethod = 'فودافون كاش';

      let cleanRecipient = saved.recipient || 'محفظة المكتب';
      if (cleanRecipient.includes('2') || parsed.methodKey === 'فودافون2') cleanRecipient = 'فودافون 2';
      else if (cleanRecipient.includes('1') || parsed.methodKey === 'فودافون1') cleanRecipient = 'فودافون 1';
      else if (cleanRecipient.includes('المكتب')) cleanRecipient = 'محفظة المكتب';
      else if (cleanRecipient.includes('عادل')) cleanRecipient = 'أ/ محمد عادل';
      else if (cleanRecipient.includes('ابو العز') || cleanRecipient.includes('أبو العز')) cleanRecipient = 'أ/ محمد أبو العز';
      else if (cleanRecipient.includes('المصنع')) cleanRecipient = 'المصنع';

      await ctx.reply(
        `✅ *تم تسجيل التحويل بنجاح*\n` +
          `━━━━━━━━━━━━━━━━━\n` +
          `📌 *الكود:* ${saved.id}\n` +
          `👤 *الراسل:* ${saved.customer_name}\n` +
          `💰 *المبلغ:* ${Number(saved.amount).toLocaleString('ar-EG')} ج.م\n` +
          `💳 *طريقة الدفع:* ${cleanMethod}\n` +
          `🏦 *المستلم:* ${cleanRecipient}\n` +
          `📋 *البيان:* ${saved.purpose || '-'}`
      );
    }
    return;
  }

  // History fallback
  if (ctx.isHistory) {
    if (/^(?:وارد|صادر)\b/i.test(ctx.body.trim())) return;
    if (/(?:مبلغ\s*التحويل|تحويل\s*مبلغ|اجمال[يى]\s*التحويل|إلى\s*المصنع|الى\s*المصنع)/i.test(ctx.body)) return;
    const leg = parseLegacyTransfer(ctx.body);
    if (leg.customerName && !/^\d+$/.test(leg.customerName.trim()) && !/^(?:المصنع|مصنع)$/i.test(leg.customerName.trim()) && leg.amount > 0) {
      await db.saveTransfer({
        message_ts: ctx.messageTsIso,
        message_date: ctx.messageDate,
        message_time: ctx.messageTime,
        sender: ctx.sender,
        sender_name: ctx.contactName,
        group_id: ctx.groupId,
        group_name: ctx.groupName,
        customer_name: leg.customerName,
        amount: leg.amount,
        method: leg.method,
        recipient: leg.recipient,
        account_type: leg.accountType,
        channel: leg.channel,
        purpose: leg.purpose,
        raw_text: ctx.body,
        whatsapp_msg_id: ctx.msgId || null,
        has_media: ctx.hasMedia,
        status: 'معتمد',
      });
    }
    return;
  }

  // Strict Mode rejection notice -> routed through Telegram HITL Approval Gate when enabled!
  if (ctx.enableTransfersReplies) {
    const errorsList = parsed.errors.map((err) => `• ${err}`).join('\n');
    const warningReply =
      `⚠️ *تنبيه: لم يتم تسجيل التحويل*\n` +
      `━━━━━━━━━━━━━━━━━\n` +
      `❌ *سبب الرفض:*\n` +
      `${errorsList}\n\n` +
      `📌 *يرجى مراجعة "الرسالة المثبتة 📌" بأعلى الجروب لمعرفة النموذج المعتمد وإعادة الإرسال.*`;

    await requestEmployeeWarningApproval({
      kind: 'transfer_rejection',
      groupId: ctx.groupId,
      groupName: ctx.groupName || 'تحويلات وسط الدلتا',
      senderName: ctx.contactName || ctx.sender,
      originalMsgId: ctx.msgId || '',
      rawMessage: ctx.body,
      detectedReason: parsed.errors.join(' | '),
      proposedReply: warningReply,
      sendDirectly: async () => {
        await ctx.reply(warningReply);
      },
    });
  }
}

export async function handleFactoryGroupMessage(ctx: TransferMessageContext): Promise<void> {
  if (ctx.settings.enable_outflows_processing === false) return;
  if (ctx.msgId && (await db.findOutflowByMessageId(ctx.msgId))) return;

  const parsed = parseFactoryOutflow(ctx.body, ctx.sender, ctx.contactName);
  if (!parsed) return;

  const isDup = await db.hasRecentDuplicateOutflow(parsed.amount, parsed.beneficiary, ctx.messageTsIso);
  if (isDup) return;

  const saved = await db.saveOutflow({
    message_ts: ctx.messageTsIso,
    date: ctx.messageDate,
    time: ctx.messageTime,
    type: parsed.type,
    beneficiary: parsed.beneficiary,
    amount: parsed.amount,
    channel: parsed.channel,
    sender: ctx.contactName || ctx.sender,
    whatsapp_msg_id: ctx.msgId || null,
    has_receipt: ctx.hasMedia,
    notes: parsed.notes,
  });

  // NEW in V2: Gemini Vision audit enabled for Factory group receipts too!
  if (!ctx.isHistory) {
    enqueueVisionAudits(ctx.mediaPayload, ctx.extraMediaPayloads, {
      linkedRecordId: saved.id,
      linkedRecordType: 'outflow',
      senderName: ctx.contactName,
      date: ctx.messageDate,
      time: ctx.messageTime,
      captionHint: ctx.body,
      textData: {
        amount: saved.amount,
        method: 'فودافون كاش',
        channel: saved.channel,
        recipient: saved.beneficiary,
      },
    });
  }
}

/**
 * Supports editing BOTH incoming transfers AND outflows (`صادر`),
 * AND recovers previously rejected transfers/outflows once edited to valid format!
 */
export async function handleTransferOrOutflowEdit(params: {
  groupId: string;
  groupName: string;
  targetId: string;
  newBody: string;
  sender: string;
  isCatchup: boolean;
  canReply?: boolean;
  sendMessage?: (jid: string, text: string) => Promise<void>;
  editTsIso: string;
  editDate: string;
  editTime: string;
}): Promise<void> {
  const { groupId, groupName, targetId, newBody, sender, isCatchup, canReply, sendMessage, editTsIso, editDate, editTime } = params;
  const editTimeAr = new Date().toLocaleTimeString('ar-EG', {
    timeZone: 'Africa/Cairo',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });

  const parsedU = parseUnifiedTransfer(newBody);

  // 1. Check if edited message is an existing OUTFLOW first
  const existingOutflow = await db.findOutflowByMessageId(targetId);
  if (existingOutflow) {
    if (parsedU.isValid && parsedU.amount > 0) {
      const { finalChannel, finalType } = resolveOutflowChannelAndType(parsedU, sender, sender, newBody);
      const oldAmt = Number(existingOutflow.amount) || 0;
      await db.updateOutflow(existingOutflow.id, {
        amount: parsedU.amount,
        beneficiary: parsedU.beneficiary || existingOutflow.beneficiary,
        method: parsedU.method || existingOutflow.method,
        method_key: parsedU.methodKey || existingOutflow.method_key,
        channel: finalChannel,
        type: finalType,
        notes: parsedU.statement || newBody,
        is_edited: true,
        edited_at: editTimeAr,
        edit_history: [...(existingOutflow.edit_history || []), { time: editTimeAr, new: newBody }],
      });
      logger.info({ id: existingOutflow.id }, 'Updated outflow via WhatsApp edit');
      const changes = oldAmt !== parsedU.amount ? [`المبلغ: ${oldAmt.toLocaleString('en-US')} ← ${parsedU.amount.toLocaleString('en-US')} ج.م`] : ['تعديل بيانات المنصرف'];
      if (!isCatchup) {
        void sendRecordEditTelegramAlert({
          recordType: 'outflow',
          recordId: existingOutflow.id,
          customerName: parsedU.beneficiary || existingOutflow.beneficiary,
          senderName: sender,
          groupName: groupName || 'تحويلات وسط الدلتا',
          changes,
        });
      }
      if (canReply && sendMessage) {
        await sendMessage(
          groupId,
          `✏️ *تم تحديث المنصرف (تعديل)*\n━━━━━━━━━━━━━━━━━\n📌 *الكود:* \`${existingOutflow.id}\`\n${changes.map((c) => `🔄 ${c}`).join('\n')}`
        );
      }
    }
    return;
  }

  // 2. Check if edited message is an existing TRANSFER (by exact message ID!)
  const existingTrf = await db.findTransferByMessageId(targetId);
  if (existingTrf) {
    const reParsed = parsedU.isValid ? parsedU : parseLegacyTransfer(newBody);
    const oldAmt = Number(existingTrf.amount) || 0;
    const newAmt = reParsed.amount > 0 ? reParsed.amount : oldAmt;
    await db.updateTransfer(existingTrf.id, {
      customer_name: reParsed.customerName || existingTrf.customer_name,
      amount: newAmt,
      method: reParsed.method || existingTrf.method,
      recipient: reParsed.recipient || existingTrf.recipient,
      channel: reParsed.channel || existingTrf.channel,
      purpose: reParsed.purpose || existingTrf.purpose,
      raw_text: newBody,
      is_edited: true,
      edited_at: editTimeAr,
      edit_history: [...(existingTrf.edit_history || []), { time: editTimeAr, new: newBody }],
    });
    logger.info({ id: existingTrf.id }, 'Updated transfer via WhatsApp edit');
    const changes: string[] = [];
    if (newAmt !== oldAmt) changes.push(`المبلغ: ${oldAmt.toLocaleString('en-US')} ← ${newAmt.toLocaleString('en-US')} ج.م`);
    if (reParsed.recipient && reParsed.recipient !== existingTrf.recipient) changes.push(`المستلم: ${existingTrf.recipient} ← ${reParsed.recipient}`);
    if (!isCatchup) {
      void sendRecordEditTelegramAlert({
        recordType: 'transfer',
        recordId: existingTrf.id,
        customerName: reParsed.customerName || existingTrf.customer_name,
        senderName: sender,
        groupName: groupName || 'تحويلات وسط الدلتا',
        changes: changes.length ? changes : ['تعديل نص رسالة التحويل على واتساب'],
      });
    }
    if (canReply && sendMessage) {
      await sendMessage(
        groupId,
        `✏️ *تم تحديث التحويل (تعديل)*\n━━━━━━━━━━━━━━━━━\n📌 *الكود:* \`${existingTrf.id}\`\n👤 *الراسل:* ${reParsed.customerName || existingTrf.customer_name}\n` +
          (changes.length ? changes.map((c) => `🔄 ${c}`).join('\n') : `💰 *المبلغ:* ${newAmt.toLocaleString('ar-EG')} ج.م`)
      );
    }
    return;
  }

  // 3. Recovery: Employee edited a previously rejected message into a valid transfer OR outflow
  if (parsedU.isValid && parsedU.amount > 0) {
    if (parsedU.isOutflow) {
      const isDup = await db.hasRecentDuplicateOutflow(parsedU.amount, parsedU.beneficiary || 'المصنع', editTsIso);
      if (isDup) return;
      const { finalChannel, finalType } = resolveOutflowChannelAndType(parsedU, sender, sender, newBody);
      const saved = await db.saveOutflow({
        message_ts: editTsIso,
        date: editDate,
        time: editTime,
        type: finalType,
        beneficiary: parsedU.beneficiary || 'المصنع',
        amount: parsedU.amount,
        method: parsedU.method,
        method_key: parsedU.methodKey,
        channel: finalChannel,
        sender,
        whatsapp_msg_id: targetId,
        notes: parsedU.statement || newBody,
      });
      logger.info({ targetId, id: saved.id, amount: parsedU.amount }, 'Recovered outflow via WhatsApp edit');
      if (canReply && sendMessage) {
        await sendMessage(
          groupId,
          `✅ *تم تسجيل المنصرف بنجاح (بعد التعديل)*\n` +
            `━━━━━━━━━━━━━━━━━\n` +
            `📌 *الكود:* ${saved.id}\n` +
            `📤 *المستفيد:* ${saved.beneficiary}\n` +
            `💰 *المبلغ:* ${Number(saved.amount).toLocaleString('ar-EG')} ج.م\n` +
            `💳 *طريقة الصرف:* ${saved.method || 'فودافون كاش'}\n` +
            `📋 *البيان:* ${saved.notes || '-'}`
        );
      }
    } else {
      const saved = await db.saveTransfer({
        message_ts: editTsIso,
        message_date: editDate,
        message_time: editTime,
        sender,
        sender_name: sender,
        group_id: groupId,
        group_name: groupName || 'تحويلات وسط الدلتا',
        customer_name: parsedU.customerName,
        amount: parsedU.amount,
        method: parsedU.method,
        method_key: parsedU.methodKey,
        recipient: parsedU.recipient,
        account_type: parsedU.accountType,
        channel: parsedU.channel,
        purpose: parsedU.purpose,
        raw_text: newBody,
        whatsapp_msg_id: targetId,
        status: 'معتمد',
      });
      logger.info({ targetId, id: saved.id, amount: parsedU.amount }, 'Recovered transfer via WhatsApp edit');
      if (canReply && sendMessage) {
        await sendMessage(
          groupId,
          `✅ *تم تسجيل التحويل بنجاح (بعد التعديل)*\n` +
            `━━━━━━━━━━━━━━━━━\n` +
            `📌 *الكود:* ${saved.id}\n` +
            `👤 *الراسل:* ${saved.customer_name}\n` +
            `💰 *المبلغ:* ${Number(saved.amount).toLocaleString('ar-EG')} ج.م\n` +
            `🏦 *المستلم:* ${saved.recipient}\n` +
            `📋 *البيان:* ${saved.purpose || '-'}`
        );
      }
    }
  }
}
