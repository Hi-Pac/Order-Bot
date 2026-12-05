import { isGeminiConfigured } from '../config/env';
import { logger } from '../lib/logger';
import { backgroundQueue } from '../lib/queue';
import {
  isSummaryTransferMessage,
  parseFactoryOutflow,
  parseLegacyTransfer,
  parseUnifiedTransfer,
} from '../parsers/transfer-parser';
import { db } from '../repositories/db';
import { requestEmployeeWarningApproval } from '../services/hitl-approval';
import { runVisionAuditPipeline } from '../services/vision-audit';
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

function enqueueVisionAudit(
  media: MediaDownloadPayload | null,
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
  if (!media || !isGeminiConfigured()) return;
  backgroundQueue.enqueue(`vision:${meta.linkedRecordType}:${meta.linkedRecordId || media.msgId}`, async () => {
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

  if (ctx.msgId) {
    const [existingTrf, existingOut] = await Promise.all([
      db.findTransferByMessageId(ctx.msgId),
      db.findOutflowByMessageId(ctx.msgId),
    ]);
    if (existingTrf || existingOut) return;
  }

  const parsed = parseUnifiedTransfer(ctx.body);
  if (!parsed.isValid && ctx.isHistory && parsed.amount > 0 && (parsed.customerName || parsed.isOutflow)) {
    parsed.isValid = true;
    parsed.purpose = parsed.purpose || 'مزامنة صامتة';
    parsed.statement = parsed.statement || 'مزامنة صامتة';
    parsed.needsReview = true;
  }

  if (parsed.isValid) {
    if (parsed.isOutflow) {
      if (!parsed.amount || parsed.amount <= 0) return;
      const isDup = await db.hasRecentDuplicateOutflow(parsed.amount, parsed.beneficiary, ctx.messageTsIso);
      if (isDup) {
        logger.info({ amount: parsed.amount, beneficiary: parsed.beneficiary }, 'Ignored duplicate strict outflow');
        return;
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
        enqueueVisionAudit(ctx.mediaPayload, {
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
      enqueueVisionAudit(ctx.mediaPayload, {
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
    enqueueVisionAudit(ctx.mediaPayload, {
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
  editTsIso: string;
  editDate: string;
  editTime: string;
}): Promise<void> {
  const { groupId, groupName, targetId, newBody, sender, isCatchup, editTsIso, editDate, editTime } = params;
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
    }
    return;
  }

  // 2. Check if edited message is an existing TRANSFER
  let existingTrf = await db.findTransferByMessageId(targetId);
  if (!existingTrf && !isCatchup) {
    existingTrf = await db.findRecentTransferBySender(sender, 60);
  }
  if (existingTrf) {
    const reParsed = parsedU.isValid ? parsedU : parseLegacyTransfer(newBody);
    await db.updateTransfer(existingTrf.id, {
      customer_name: reParsed.customerName || existingTrf.customer_name,
      amount: reParsed.amount > 0 ? reParsed.amount : existingTrf.amount,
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
    return;
  }

  // 3. Recovery: Employee edited a previously rejected message into a valid transfer OR outflow
  if (parsedU.isValid && parsedU.amount > 0) {
    if (parsedU.isOutflow) {
      const { finalChannel, finalType } = resolveOutflowChannelAndType(parsedU, sender, sender, newBody);
      await db.saveOutflow({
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
      logger.info({ targetId, amount: parsedU.amount }, 'Recovered outflow via WhatsApp edit');
    } else {
      await db.saveTransfer({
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
      logger.info({ targetId, amount: parsedU.amount }, 'Recovered transfer via WhatsApp edit');
    }
  }
}
