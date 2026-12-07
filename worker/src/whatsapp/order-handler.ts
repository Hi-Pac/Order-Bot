import { loadErpCache } from '../lib/erp-client';
import { logger } from '../lib/logger';
import { sendAiReviewOrderTelegramAlert, sendRecordEditTelegramAlert } from '../lib/notifier';
import { parseOrderWithAiFallback } from '../parsers/ai-fallback';
import { requestEmployeeWarningApproval } from '../services/hitl-approval';
import { auditOrderPricing, getLearnedPricingRules } from '../services/order-pricing';
import {
  isOrderPart1,
  isOrderPart2,
  parseOrder,
  parsePart1,
  parsePart2,
  parseQuickOrderCommand,
} from '../parsers/order-parser';
import { db } from '../repositories/db';
import { BotOrder, BotSettings } from '../types/models';

export type ReplyFn = (text: string) => Promise<void>;

export interface OrderMessageContext {
  body: string;
  sender: string;
  contactName: string;
  groupId: string;
  groupName: string;
  msgId: string;
  messageTsIso: string;
  messageDate: string;
  messageTime: string;
  quotedStanzaId: string;
  quotedText: string;
  isHistory: boolean;
  enableOrdersReplies: boolean;
  settings: BotSettings;
  reply: ReplyFn;
}

function formatOrderConfirmationCard(order: BotOrder): string {
  const phoneStr = order.phone ? `(${order.phone})` : '';
  const amountStr =
    order.collection_amount && Number(order.collection_amount) > 0
      ? `${Number(order.collection_amount).toLocaleString('ar-EG')} ج.م`
      : 'مطلوب التواصل مع الفرع لمعرفة التحصيل';
  const reviewTag = order.needs_review ? '\n⚠️ *ملحوظة:* تم تحليلها بالذكاء الاصطناعي وتحتاج مراجعة سريعة' : '';

  return (
    `✅ *تم اعتماد الطلبية بنجاح*\n` +
    `━━━━━━━━━━━━━━━━━\n` +
    `📌 *كود الطلب:* \`${order.id}\`\n` +
    `👤 *العميل:* ${order.customer_name || 'عميل'} ${phoneStr}\n` +
    `💰 *المطلوب تحصيله:* ${amountStr}${reviewTag}`
  );
}

/**
 * Silent Shadow Pricing & Discount Audit (Owner-First on Telegram — NEVER auto-sent to employees!).
 * Checks completed orders against ERP catalog prices, customer/distributor discount rates,
 * nearby deposit transfers, old balance, and owner-taught rules.
 */
async function runShadowPricingAuditForOrder(order: BotOrder, ctx: OrderMessageContext): Promise<void> {
  if (ctx.isHistory || !order.is_complete || order.status === 'ملغي') return;
  if (!order.collection_amount || Number(order.collection_amount) <= 0) return;

  try {
    const [erpCache, allTransfers, aliasesMap, learnedRules] = await Promise.all([
      loadErpCache(),
      db.getTransfers(),
      db.getAuditAliases(),
      getLearnedPricingRules(),
    ]);
    if (!erpCache.products?.length) return;

    const cutoffIso = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const recentTransfers = allTransfers.filter((t) => String(t.message_ts || '') >= cutoffIso);

    const res = auditOrderPricing({
      order,
      erpCache,
      transfers: recentTransfers,
      distributorGroups: ctx.settings.distributor_groups || [],
      customerAliases: Object.values(aliasesMap || {}),
      learnedRules,
    });

    if (!res.shouldAlertOwner) return;

    const breakdownLines = res.lines
      .slice(0, 6)
      .map((l) => `• ${l.quantity} × ${l.matchedProductName} (${l.unitPrice} ج) = ${l.lineTotal.toLocaleString('en-US')} ج`)
      .join('\n');

    const custLabel = res.resolvedDistributor
      ? `${res.customerRaw} (موزع: ${res.resolvedDistributor})`
      : res.resolvedErpCustomer || res.customerRaw || 'غير محدد';

    const detailedReason =
      `العميل: ${custLabel}\n` +
      `${breakdownLines}\n` +
      `• إجمالي الكتالوج: ${res.grossTotal.toLocaleString('en-US')} ج.م | الخصم المطبّق: ${res.appliedDiscountPct}%\n` +
      `• الصافي المتوقع: ${res.expectedCollection.toLocaleString('en-US')} ج.م\n` +
      `• التحصيل المكتوب: ${res.actualCollection.toLocaleString('en-US')} ج.م\n` +
      `• الفرق: ${res.diff > 0 ? '+' : ''}${res.diff.toLocaleString('en-US')} ج.م (${res.diffPct > 0 ? '+' : ''}${res.diffPct}%)`;

    const proposedEmployeeMsg =
      `⚠️ *مراجعة حسبة التحصيل للطلبية*\n` +
      `━━━━━━━━━━━━━━━━━\n` +
      `📌 *كود الطلب:* \`${order.id}\`\n` +
      `👤 *العميل:* ${order.customer_name || 'العميل'}\n` +
      `💰 *التحصيل المكتوب:* ${Number(order.collection_amount).toLocaleString('ar-EG')} ج.م\n` +
      `🧮 *الصافي المتوقع حسب الأسعار والخصم (${res.appliedDiscountPct}%):* ${Math.round(res.expectedCollection).toLocaleString('ar-EG')} ج.م\n` +
      `📌 يرجى مراجعة الحسبة أو توضيح إن كان هناك عربون/حساب قديم/خصم خاص، وفي حال وجود تعديل يرجى عمل *Reply* بـ \`تعديل التحصيل ...\``;

    await requestEmployeeWarningApproval({
      kind: 'order_pricing_mismatch',
      groupId: ctx.groupId,
      groupName: ctx.groupName || 'طلبيات وسط الدلتا',
      senderName: ctx.contactName || ctx.sender,
      originalMsgId: order.part2_msg_id || order.part1_msg_id || ctx.msgId || '',
      rawMessage: `${order.raw_part1 || ''}\n${order.raw_part2 || ''}`.trim().slice(0, 320),
      detectedReason: detailedReason,
      proposedReply: proposedEmployeeMsg,
      metadata: {
        orderId: order.id,
        customerName: res.customerRaw,
        erpCustomer: res.resolvedErpCustomer,
        expectedCollection: res.expectedCollection,
        actualCollection: res.actualCollection,
        diff: res.diff,
      },
      forceHoldForOwner: true, // NEVER auto-spam employees on pricing diffs without owner approval!
      sendDirectly: async () => {},
    });
  } catch (err) {
    logger.warn({ err, orderId: order.id }, 'Shadow pricing audit failed safely');
  }
}

export function isOrdersBotNotice(body: string): boolean {
  return (
    body.startsWith('✅ *تم اعتماد الطلبية') ||
    body.startsWith('✏️ *تم تحديث') ||
    body.startsWith('🚫 *تم إلغاء') ||
    body.startsWith('💡 *تم رصد أصناف') ||
    body.includes('كود الطلب:')
  );
}

export async function handleOrderGroupMessage(ctx: OrderMessageContext): Promise<void> {
  if (ctx.settings.enable_orders_processing === false) return;
  if (isOrdersBotNotice(ctx.body)) return;

  if (ctx.isHistory && ctx.msgId) {
    const existing = await db.findOrderByMessageId(ctx.msgId);
    if (existing?.is_complete) return;
  }

  // 1. Quick Edit / Cancel Commands (STRICT: MUST Reply/Quote original order or Bot confirmation!)
  const quickCmd = parseQuickOrderCommand(ctx.body);
  if (quickCmd && !ctx.isHistory) {
    let targetOrder: BotOrder | null = null;
    if (ctx.quotedText) {
      const mId = ctx.quotedText.match(/ORD-[A-Za-z0-9-]+/);
      if (mId) {
        targetOrder = await db.getOrderById(mId[0]);
      }
    }
    if (!targetOrder && ctx.quotedStanzaId) {
      targetOrder = await db.findOrderByMessageId(ctx.quotedStanzaId);
    }

    if (!targetOrder) {
      if (ctx.enableOrdersReplies) {
        const guidance =
          `⚠️ *تنبيه: لم يتم تنفيذ التعديل/الإلغاء*\n` +
          `━━━━━━━━━━━━━━━━━\n` +
          `📌 لتعديل أو إلغاء أي طلبية بدقة، يُرجى عمل *رد (Reply)* على رسالة الطلبية الأصلية أو على رسالة تأكيد البوت ثم كتابة التعديل (مثال: \`تعديل التحصيل 4500\` أو \`إلغاء\`).`;
        await requestEmployeeWarningApproval({
          kind: 'edit_missing_reply_warning',
          groupId: ctx.groupId,
          groupName: ctx.groupName || 'طلبيات وسط الدلتا',
          senderName: ctx.contactName || ctx.sender,
          originalMsgId: ctx.msgId || '',
          rawMessage: ctx.body,
          detectedReason: 'أمر تعديل/إلغاء طلبية بدون عمل Reply على رسالة الطلبية أو رد البوت',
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
    const history = [...(targetOrder.edit_history || []), { time: editTimeAr, new: ctx.body }];

    if (quickCmd.type === 'amount' || quickCmd.type === 'phone' || quickCmd.type === 'multi') {
      const newAmt =
        quickCmd.type === 'amount'
          ? quickCmd.value
          : quickCmd.type === 'multi' && quickCmd.amount
            ? quickCmd.amount
            : targetOrder.collection_amount;
      const newPhone =
        quickCmd.type === 'phone'
          ? quickCmd.value
          : quickCmd.type === 'multi' && quickCmd.phone
            ? quickCmd.phone
            : targetOrder.phone;

      const changes: string[] = [];
      if (newAmt !== targetOrder.collection_amount) {
        changes.push(`التحصيل: ${Number(targetOrder.collection_amount || 0).toLocaleString('en-US')} ← ${Number(newAmt).toLocaleString('en-US')} ج.م`);
      }
      if (newPhone && newPhone !== targetOrder.phone) {
        changes.push(`الهاتف: ${targetOrder.phone || '-'} ← ${newPhone}`);
      }

      await db.updateOrder(targetOrder.id, {
        collection_amount: newAmt,
        phone: newPhone,
        is_complete: true,
        is_edited: true,
        edited_at: editTimeAr,
        edit_history: history,
      });

      if (ctx.enableOrdersReplies) {
        const lines = [
          `✏️ *تم تحديث بيانات الطلبية (تعديل)*`,
          `━━━━━━━━━━━━━━━━━`,
          `📌 *كود الطلب:* \`${targetOrder.id}\``,
          `👤 *العميل:* ${targetOrder.customer_name || 'عميل'} ${newPhone ? `(${newPhone})` : ''}`,
          ...(changes.length > 0
            ? changes.map((c) => `🔄 ${c}`)
            : [`💰 *التحصيل الحالي:* ${Number(newAmt).toLocaleString('ar-EG')} ج.م`]),
        ];
        await ctx.reply(lines.join('\n'));
      }

      void sendRecordEditTelegramAlert({
        recordType: 'order',
        recordId: targetOrder.id,
        customerName: targetOrder.customer_name || 'عميل',
        senderName: ctx.contactName || ctx.sender,
        groupName: ctx.groupName || 'طلبيات وسط الدلتا',
        changes: changes.length ? changes : [`تأكيد/تحديث: ${ctx.body}`],
      });
      return;
    }

    if (quickCmd.type === 'items' || quickCmd.type === 'address' || quickCmd.type === 'customer') {
      const changes: string[] = [];
      const patch: Partial<BotOrder> = {
        is_edited: true,
        edited_at: editTimeAr,
        edit_history: history,
      };
      if (quickCmd.type === 'items') {
        const rep = parsePart1(quickCmd.rawPart1);
        const oldCnt = (targetOrder.items || []).reduce((s, i) => s + (Number(i.quantity) || 0), 0);
        const newCnt = (rep.items || []).reduce((s, i) => s + (Number(i.quantity) || 0), 0);
        if (rep.items.length) patch.items = rep.items;
        if (rep.weight) patch.weight = rep.weight;
        if (rep.texture) patch.texture = rep.texture;
        if (rep.address) patch.address = rep.address;
        if (rep.gifts.length) patch.gifts = rep.gifts;
        patch.raw_part1 = quickCmd.rawPart1;
        changes.push(`تعديل الأصناف (إجمالي العبوات: ${oldCnt} ← ${newCnt})`);
      } else if (quickCmd.type === 'address') {
        changes.push(`العنوان: ${targetOrder.address || '-'} ← ${quickCmd.value}`);
        patch.address = quickCmd.value;
      } else if (quickCmd.type === 'customer') {
        changes.push(`العميل: ${targetOrder.customer_name || '-'} ← ${quickCmd.value}`);
        patch.customer_name = quickCmd.value;
      }
      const updated = await db.updateOrder(targetOrder.id, patch);
      if (updated && ctx.enableOrdersReplies) {
        await ctx.reply(
          `✏️ *تم تحديث بيانات الطلبية (تعديل)*\n` +
            `━━━━━━━━━━━━━━━━━\n` +
            `📌 *كود الطلب:* \`${updated.id}\`\n` +
            `👤 *العميل:* ${updated.customer_name || 'عميل'}\n` +
            changes.map((c) => `🔄 ${c}`).join('\n')
        );
      }
      void sendRecordEditTelegramAlert({
        recordType: 'order',
        recordId: targetOrder.id,
        customerName: (patch.customer_name as string) || targetOrder.customer_name || 'عميل',
        senderName: ctx.contactName || ctx.sender,
        groupName: ctx.groupName || 'طلبيات وسط الدلتا',
        changes,
      });
      return;
    }

    if (quickCmd.type === 'cancel') {
      await db.updateOrder(targetOrder.id, {
        status: 'ملغي',
        is_edited: true,
        edited_at: editTimeAr,
        edit_history: history,
      });
      if (ctx.enableOrdersReplies) {
        await ctx.reply(
          `🚫 *تم إلغاء الطلبية*\n━━━━━━━━━━━━━━━━━\n📌 *كود الطلب:* \`${targetOrder.id}\`\n👤 *العميل:* ${targetOrder.customer_name}\n⚠️ *الحالة:* ملغي بناءً على طلب الموظف`
        );
      }
      void sendRecordEditTelegramAlert({
        recordType: 'order',
        recordId: targetOrder.id,
        customerName: targetOrder.customer_name || 'عميل',
        senderName: ctx.contactName || ctx.sender,
        groupName: ctx.groupName || 'طلبيات وسط الدلتا',
        actionLabel: '🚫 <b>إلغاء طلبية بواسطة موظف</b>',
        changes: [`تغيير الحالة: ${targetOrder.status} ← ملغي`, `المبلغ: ${Number(targetOrder.collection_amount || 0).toLocaleString('en-US')} ج.م`],
      });
      return;
    }
  }

  // 2. Deterministic Regex Parsing (Fast Path)
  const isPart1 = isOrderPart1(ctx.body);
  const isPart2 = isOrderPart2(ctx.body);

  // Case A: Full Order in single message
  if (isPart1 && isPart2) {
    const prevPending = await db.getLatestPendingOrderBySender(ctx.sender);
    if (prevPending) await db.deletePendingOrder(prevPending.part1_msg_id);

    const parsed = parseOrder(ctx.body, ctx.body);
    const saved = await db.saveOrder({
      sender: ctx.sender,
      sender_name: ctx.contactName,
      group_id: ctx.groupId,
      group_name: ctx.groupName,
      message_ts: ctx.messageTsIso,
      message_date: ctx.messageDate,
      message_time: ctx.messageTime,
      customer_name: parsed.customerName,
      shop_name: parsed.shopName,
      phone: parsed.phone,
      address: parsed.address,
      order_date: parsed.orderDate,
      items: parsed.items,
      weight: parsed.weight,
      texture: parsed.texture,
      gifts: parsed.gifts,
      shipping_notes: parsed.shippingNotes,
      notes: parsed.notes,
      collection_amount: parsed.collectionAmount,
      raw_part1: parsed.rawPart1,
      raw_part2: parsed.rawPart2,
      part1_msg_id: ctx.msgId || null,
      part2_msg_id: ctx.msgId || null,
      status: 'قيد التشغيل',
      is_complete: true,
    });

    logger.info({ id: saved.id, customer: saved.customer_name }, 'Saved full order');
    if (ctx.enableOrdersReplies) await ctx.reply(formatOrderConfirmationCard(saved));
    void runShadowPricingAuditForOrder(saved, ctx);
    return;
  }

  // Case B: Part 2 received (Collection & Phone)
  if (isPart2) {
    // 1. Exact Quote Match against DB pending orders
    let matchedPending = ctx.quotedStanzaId ? await db.getPendingOrderById(ctx.quotedStanzaId) : null;
    if (matchedPending) {
      await db.deletePendingOrder(matchedPending.part1_msg_id);
      const rawP1 = String(matchedPending.parsed_data?.rawPart1 || '');
      const full = parseOrder(rawP1, ctx.body);
      const saved = await db.saveOrder({
        sender: ctx.sender,
        sender_name: ctx.contactName,
        group_id: ctx.groupId,
        group_name: ctx.groupName,
        message_ts: matchedPending.message_ts || ctx.messageTsIso,
        message_date: matchedPending.message_date || ctx.messageDate,
        message_time: matchedPending.message_time || ctx.messageTime,
        customer_name: full.customerName,
        shop_name: full.shopName,
        phone: full.phone,
        address: full.address,
        order_date: full.orderDate,
        items: full.items,
        weight: full.weight,
        texture: full.texture,
        gifts: full.gifts,
        shipping_notes: full.shippingNotes,
        notes: full.notes,
        collection_amount: full.collectionAmount,
        raw_part1: full.rawPart1,
        raw_part2: full.rawPart2,
        part1_msg_id: matchedPending.part1_msg_id,
        part2_msg_id: ctx.msgId || null,
        status: 'قيد التشغيل',
        is_complete: true,
      });
      if (ctx.enableOrdersReplies) await ctx.reply(formatOrderConfirmationCard(saved));
      void runShadowPricingAuditForOrder(saved, ctx);
      return;
    }

    // 2. Exact Quote Match against already-saved order (show EDIT card if already complete!)
    if (ctx.quotedStanzaId) {
      const quotedOrder = await db.findOrderByMessageId(ctx.quotedStanzaId);
      if (quotedOrder) {
        const wasComplete = Boolean(quotedOrder.is_complete);
        const oldAmt = Number(quotedOrder.collection_amount) || 0;
        const oldPhone = quotedOrder.phone || '';
        const p2 = parsePart2(ctx.body);
        const newAmt = p2.collectionAmount || oldAmt;
        const newPhone = p2.phone || oldPhone;
        const editTimeAr = new Date().toLocaleTimeString('ar-EG', {
          timeZone: 'Africa/Cairo',
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        });
        const updated = await db.updateOrder(quotedOrder.id, {
          collection_amount: newAmt,
          phone: newPhone,
          raw_part2: ctx.body,
          part2_msg_id: ctx.msgId || quotedOrder.part2_msg_id,
          is_complete: true,
          needs_review: false,
          ...(wasComplete
            ? {
                is_edited: true,
                edited_at: editTimeAr,
                edit_history: [...(quotedOrder.edit_history || []), { time: editTimeAr, new: ctx.body }],
              }
            : {}),
        });
        if (updated && ctx.enableOrdersReplies) {
          if (wasComplete) {
            const changes: string[] = [];
            if (newAmt !== oldAmt) {
              changes.push(`التحصيل: ${oldAmt.toLocaleString('en-US')} ← ${newAmt.toLocaleString('en-US')} ج.م`);
            }
            if (newPhone !== oldPhone) {
              changes.push(`الهاتف: ${oldPhone || '-'} ← ${newPhone}`);
            }
            await ctx.reply(
              `✏️ *تم تحديث بيانات الطلبية (تعديل)*\n` +
                `━━━━━━━━━━━━━━━━━\n` +
                `📌 *كود الطلب:* \`${updated.id}\`\n` +
                `👤 *العميل:* ${updated.customer_name || 'عميل'} ${newPhone ? `(${newPhone})` : ''}\n` +
                (changes.length ? changes.map((c) => `🔄 ${c}`).join('\n') : `💰 *المطلوب تحصيله:* ${newAmt.toLocaleString('ar-EG')} ج.م`)
            );
            void sendRecordEditTelegramAlert({
              recordType: 'order',
              recordId: updated.id,
              customerName: updated.customer_name || 'عميل',
              senderName: ctx.contactName || ctx.sender,
              groupName: ctx.groupName || 'طلبيات وسط الدلتا',
              changes: changes.length ? changes : [`تحديث التحصيل: ${newAmt} ج.م`],
            });
          } else {
            await ctx.reply(formatOrderConfirmationCard(updated));
          }
        }
        if (updated) void runShadowPricingAuditForOrder(updated, ctx);
        return;
      }
    }

    // 3. Quoted text itself is Part 1
    if (ctx.quotedText && isOrderPart1(ctx.quotedText)) {
      const full = parseOrder(ctx.quotedText, ctx.body);
      const saved = await db.saveOrder({
        sender: ctx.sender,
        sender_name: ctx.contactName,
        group_id: ctx.groupId,
        group_name: ctx.groupName,
        message_ts: ctx.messageTsIso,
        message_date: ctx.messageDate,
        message_time: ctx.messageTime,
        customer_name: full.customerName,
        shop_name: full.shopName,
        phone: full.phone,
        address: full.address,
        order_date: full.orderDate,
        items: full.items,
        weight: full.weight,
        texture: full.texture,
        gifts: full.gifts,
        shipping_notes: full.shippingNotes,
        notes: full.notes,
        collection_amount: full.collectionAmount,
        raw_part1: full.rawPart1,
        raw_part2: full.rawPart2,
        part1_msg_id: ctx.quotedStanzaId || null,
        part2_msg_id: ctx.msgId || null,
        status: 'قيد التشغيل',
        is_complete: true,
      });
      if (ctx.enableOrdersReplies) await ctx.reply(formatOrderConfirmationCard(saved));
      void runShadowPricingAuditForOrder(saved, ctx);
      return;
    }

    // 4. Fallback to latest pending order in DB from same sender within 10 minutes
    const senderPending = await db.getLatestPendingOrderBySender(ctx.sender);
    if (senderPending) {
      const gapMs = Math.abs(new Date(ctx.messageTsIso).getTime() - new Date(senderPending.message_ts).getTime());
      if (gapMs <= 10 * 60 * 1000) {
        await db.deletePendingOrder(senderPending.part1_msg_id);
        const full = parseOrder(String(senderPending.parsed_data?.rawPart1 || ''), ctx.body);
        const saved = await db.saveOrder({
          sender: ctx.sender,
          sender_name: ctx.contactName,
          group_id: ctx.groupId,
          group_name: ctx.groupName,
          message_ts: senderPending.message_ts || ctx.messageTsIso,
          message_date: senderPending.message_date || ctx.messageDate,
          message_time: senderPending.message_time || ctx.messageTime,
          customer_name: full.customerName,
          shop_name: full.shopName,
          phone: full.phone,
          address: full.address,
          order_date: full.orderDate,
          items: full.items,
          weight: full.weight,
          texture: full.texture,
          gifts: full.gifts,
          shipping_notes: full.shippingNotes,
          notes: full.notes,
          collection_amount: full.collectionAmount,
          raw_part1: full.rawPart1,
          raw_part2: full.rawPart2,
          part1_msg_id: senderPending.part1_msg_id,
          part2_msg_id: ctx.msgId || null,
          status: 'قيد التشغيل',
          is_complete: true,
        });
        if (ctx.enableOrdersReplies) await ctx.reply(formatOrderConfirmationCard(saved));
        void runShadowPricingAuditForOrder(saved, ctx);
        return;
      }
    }

    // 5. Fallback to incomplete saved order from same sender within 45 min
    const incompleteOrder = await db.findPendingIncompleteOrderBySender(ctx.sender, ctx.messageTsIso);
    if (incompleteOrder) {
      const p2 = parsePart2(ctx.body);
      const updated = await db.updateOrder(incompleteOrder.id, {
        collection_amount: p2.collectionAmount || incompleteOrder.collection_amount,
        phone: p2.phone || incompleteOrder.phone,
        raw_part2: ctx.body,
        part2_msg_id: ctx.msgId || null,
        is_complete: true,
        needs_review: false,
      });
      if (updated && ctx.enableOrdersReplies) await ctx.reply(formatOrderConfirmationCard(updated));
      if (updated) void runShadowPricingAuditForOrder(updated, ctx);
      return;
    }
    return;
  }

  // Case C: Part 1 received -> Persist in Supabase bot_pending_orders (survives restarts!)
  if (isPart1) {
    const p1 = parsePart1(ctx.body);
    const expiresAt = new Date(
      (ctx.isHistory ? new Date(ctx.messageTsIso).getTime() : Date.now()) + 3 * 60 * 1000
    ).toISOString();

    await db.upsertPendingOrder({
      part1_msg_id: ctx.msgId || `p1-${Date.now()}`,
      sender: ctx.sender,
      sender_name: ctx.contactName,
      group_id: ctx.groupId,
      group_name: ctx.groupName,
      message_ts: ctx.messageTsIso,
      message_date: ctx.messageDate,
      message_time: ctx.messageTime,
      parsed_data: p1 as unknown as Record<string, unknown>,
      is_history: ctx.isHistory,
      expires_at: expiresAt,
    });
    logger.info({ msgId: ctx.msgId, customer: p1.customerName }, 'Persisted Part 1 pending order in Supabase');
    return;
  }

  // Case D: Hybrid AI Fallback (Gemini Flash) when Regex fails on non-standard order phrasing
  if (!ctx.isHistory && ctx.settings.enable_ai_order_fallback !== false) {
    const aiResult = await parseOrderWithAiFallback(ctx.body);
    if (aiResult) {
      const o = aiResult.order;
      const saved = await db.saveOrder({
        sender: ctx.sender,
        sender_name: ctx.contactName,
        group_id: ctx.groupId,
        group_name: ctx.groupName,
        message_ts: ctx.messageTsIso,
        message_date: ctx.messageDate,
        message_time: ctx.messageTime,
        customer_name: o.customerName,
        shop_name: o.shopName,
        phone: o.phone,
        address: o.address,
        order_date: o.orderDate,
        items: o.items,
        weight: o.weight,
        texture: o.texture,
        gifts: o.gifts,
        shipping_notes: o.shippingNotes,
        notes: o.notes,
        collection_amount: o.collectionAmount,
        raw_part1: o.rawPart1,
        raw_part2: '',
        part1_msg_id: ctx.msgId || null,
        part2_msg_id: o.isComplete ? ctx.msgId || null : null,
        status: 'قيد التشغيل',
        is_complete: o.isComplete,
        ai_parsed: true,
        ai_confidence: aiResult.confidence,
        needs_review: aiResult.needsReview,
      });
      logger.info(
        { id: saved.id, confidence: aiResult.confidence, needsReview: aiResult.needsReview },
        'Order extracted via Gemini Flash AI Fallback'
      );
      if (saved.needs_review) {
        void sendAiReviewOrderTelegramAlert(saved);
      }
      if (ctx.enableOrdersReplies) await ctx.reply(formatOrderConfirmationCard(saved));
    }
  }
}

export async function flushExpiredPendingOrders(
  sendMessage: (jid: string, text: string) => Promise<void>,
  settings: BotSettings,
  isWithinWorkingHours: boolean
): Promise<void> {
  const expired = await db.getExpiredPendingOrders();
  for (const entry of expired) {
    try {
      await db.deletePendingOrder(entry.part1_msg_id);
      const p1 = entry.parsed_data || {};
      const saved = await db.saveOrder({
        sender: entry.sender,
        sender_name: entry.sender_name,
        group_id: entry.group_id,
        group_name: entry.group_name,
        message_ts: entry.message_ts,
        message_date: entry.message_date,
        message_time: entry.message_time,
        customer_name: p1.fullCustomerName || p1.customerName || p1.shopName || '',
        shop_name: p1.shopName || '',
        address: p1.address || '',
        order_date: p1.orderDate || '',
        items: p1.items || [],
        weight: p1.weight || '',
        texture: p1.texture || '',
        gifts: p1.gifts || [],
        shipping_notes: p1.shippingNotes || [],
        notes: p1.notes || [],
        raw_part1: p1.rawPart1 || '',
        part1_msg_id: entry.part1_msg_id,
        status: 'قيد التشغيل',
        is_complete: false,
      });

      const canReply =
        !entry.is_history &&
        settings.enable_bot_replies !== false &&
        settings.enable_orders_bot_replies !== false &&
        isWithinWorkingHours;

      if (canReply) {
        const reminderText =
          `💡 *تم رصد أصناف طلبية (${saved.customer_name || 'العميل'})* ⏳\n` +
          `📌 *كود مؤقت:* ${saved.id}\n` +
          `برجاء إرسال *مبلغ التحصيل* و*رقم هاتف العميل* لاعتماد الطلبية بالكامل وإرسالها للتجهيز.`;

        await requestEmployeeWarningApproval({
          kind: 'order_missing_part2',
          groupId: entry.group_id,
          groupName: entry.group_name || 'طلبيات وسط الدلتا',
          senderName: entry.sender_name || entry.sender,
          originalMsgId: entry.part1_msg_id || '',
          rawMessage: p1.rawPart1 || '',
          detectedReason: `تم إرسال أصناف الطلبية (${saved.customer_name || 'عميل'}) ولم يصل الجزء الثاني (مبلغ التحصيل) خلال مهلة الانتظار`,
          proposedReply: reminderText,
          sendDirectly: async () => {
            await sendMessage(entry.group_id, reminderText);
          },
        });
      }
    } catch (err) {
      logger.error({ err, part1MsgId: entry.part1_msg_id }, 'Failed flushing expired pending order');
    }
  }
}

export async function handleOrderEdit(params: {
  groupId: string;
  targetId: string;
  newBody: string;
  sender: string;
  isCatchup: boolean;
  canReply: boolean;
  sendMessage: (jid: string, text: string) => Promise<void>;
}): Promise<void> {
  const { groupId, targetId, newBody, sender, isCatchup, canReply, sendMessage } = params;

  // Update pending DB order if Part 1 is still waiting for Part 2
  const pending = await db.getPendingOrderById(targetId);
  if (pending && isOrderPart1(newBody)) {
    const p1 = parsePart1(newBody);
    await db.upsertPendingOrder({
      ...pending,
      parsed_data: p1 as unknown as Record<string, unknown>,
    });
    return;
  }

  let existing = await db.findOrderByMessageId(targetId);
  if (!existing && !isCatchup) {
    existing = await db.findRecentOrderBySender(sender, 60);
  }
  if (!existing) return;

  let updatedPart1 = existing.raw_part1;
  let updatedPart2 = existing.raw_part2;
  if (existing.part1_msg_id === targetId || (!existing.part1_msg_id && isOrderPart1(newBody))) {
    updatedPart1 = newBody;
  } else if (existing.part2_msg_id === targetId || (!existing.part2_msg_id && isOrderPart2(newBody))) {
    updatedPart2 = newBody;
  } else if (isOrderPart1(newBody)) {
    updatedPart1 = newBody;
  } else if (isOrderPart2(newBody)) {
    updatedPart2 = newBody;
  }

  const reParsed = parseOrder(updatedPart1, updatedPart2);
  const editTime = new Date().toLocaleTimeString('ar-EG', {
    timeZone: 'Africa/Cairo',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
  const history = [...(existing.edit_history || []), { time: editTime, new: newBody }];

  const oldAmt = Number(existing.collection_amount) || 0;
  const oldItemsCount = (existing.items || []).reduce((s, i) => s + (Number(i.quantity) || 0), 0);
  const newItems = reParsed.items.length ? reParsed.items : existing.items;
  const newItemsCount = (newItems || []).reduce((s, i) => s + (Number(i.quantity) || 0), 0);
  const newAmt = reParsed.collectionAmount || existing.collection_amount;

  const updated = await db.updateOrder(existing.id, {
    customer_name: reParsed.customerName || existing.customer_name,
    shop_name: reParsed.shopName || existing.shop_name,
    phone: reParsed.phone || existing.phone,
    address: reParsed.address || existing.address,
    order_date: reParsed.orderDate || existing.order_date,
    items: newItems,
    weight: reParsed.weight || existing.weight,
    texture: reParsed.texture || existing.texture,
    gifts: reParsed.gifts,
    shipping_notes: reParsed.shippingNotes,
    notes: reParsed.notes,
    collection_amount: newAmt,
    raw_part1: updatedPart1,
    raw_part2: updatedPart2,
    is_edited: true,
    edited_at: editTime,
    edit_history: history,
  });

  if (updated) {
    const changes: string[] = [];
    if (newItemsCount !== oldItemsCount || updatedPart1 !== existing.raw_part1) {
      changes.push(`تعديل الأصناف/الكميات (إجمالي العبوات: ${oldItemsCount} ← ${newItemsCount})`);
    }
    if (newAmt !== oldAmt) {
      changes.push(`التحصيل: ${oldAmt.toLocaleString('en-US')} ← ${Number(newAmt).toLocaleString('en-US')} ج.م`);
    }
    if (!isCatchup) {
      void sendRecordEditTelegramAlert({
        recordType: 'order',
        recordId: updated.id,
        customerName: updated.customer_name || 'عميل',
        senderName: sender,
        groupName: updated.group_name || 'طلبيات وسط الدلتا',
        changes: changes.length ? changes : ['تعديل نص رسالة الطلبية على واتساب'],
      });
    }
    if (canReply) {
      const amountStr =
        updated.collection_amount > 0
          ? `${Number(updated.collection_amount).toLocaleString('ar-EG')} ج.م`
          : 'مطلوب التواصل مع الفرع';
      const phoneStr = updated.phone ? `(${updated.phone})` : '';
      await sendMessage(
        groupId,
        `✏️ *تم تحديث بيانات الطلبية (تعديل)*\n` +
          `━━━━━━━━━━━━━━━━━\n` +
          `📌 *كود الطلب:* \`${updated.id}\`\n` +
          `👤 *العميل:* ${updated.customer_name || 'عميل'} ${phoneStr}\n` +
          (changes.length ? `${changes.map((c) => `🔄 ${c}`).join('\n')}\n` : '') +
          `💰 *المطلوب تحصيله:* ${amountStr}`
      );
    }
  }
}
