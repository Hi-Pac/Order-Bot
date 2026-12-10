import { getBotSupabase } from '../lib/supabase';
import {
  formatCairoDate,
  formatCairoTime,
  generateOrderId,
  generateSmartFinancialId,
  getMethodTag,
  normalizeAlef,
  normalizeArabicName,
} from '../parsers/normalize';
import {
  ArbitrationDecisionRecord,
  AuditDismissedEntry,
  AuditResolutionEntry,
  BotOrder,
  BotOutflow,
  BotReceiptAudit,
  BotTransfer,
  CustomerAliasEntry,
  ErpReturn,
  SmartAuditRules,
} from '../types/models';

async function fetchAllOrderedRows<T>(
  table: string,
  orderCol = 'message_ts',
  pageSize = 1000,
  maxPages = 25
): Promise<T[]> {
  const sb = getBotSupabase();
  const all: T[] = [];
  for (let page = 0; page < maxPages; page++) {
    const from = page * pageSize;
    const to = from + pageSize - 1;
    const { data, error } = await sb
      .from(table)
      .select('*')
      .order(orderCol, { ascending: false })
      .range(from, to);
    if (error) throw error;
    const chunk = (data || []) as T[];
    all.push(...chunk);
    if (chunk.length < pageSize) break;
  }
  return all;
}

export const db = {
  // ---------------- GROUPS ----------------
  async getGroups() {
    const { data, error } = await getBotSupabase().from('bot_groups').select('*').order('name');
    if (error) throw error;
    return data || [];
  },

  async upsertGroups(groups: Array<{ id: string; name: string; unread_count?: number }>) {
    if (!groups.length) return;
    const rows = groups
      .filter((g) => g.id && g.name)
      .map((g) => ({
        id: g.id,
        name: g.name,
        unread_count: g.unread_count ?? 0,
        updated_at: new Date().toISOString(),
      }));
    if (!rows.length) return;
    const { error } = await getBotSupabase().from('bot_groups').upsert(rows, { onConflict: 'id' });
    if (error) throw error;
  },

  // ---------------- MESSAGES & DELETED IDS ----------------
  async isDeletedMsgId(msgId: string): Promise<boolean> {
    if (!msgId) return false;
    const { data } = await getBotSupabase()
      .from('bot_deleted_msg_ids')
      .select('msg_id')
      .eq('msg_id', msgId.trim())
      .maybeSingle();
    return Boolean(data);
  },

  async markDeletedMsgIds(ids: Array<string | null | undefined>) {
    const clean = ids.map((x) => String(x || '').trim()).filter(Boolean);
    if (!clean.length) return;
    await getBotSupabase()
      .from('bot_deleted_msg_ids')
      .upsert(
        clean.map((msg_id) => ({ msg_id })),
        { onConflict: 'msg_id' }
      );
  },

  async saveMessage(msg: {
    id: string;
    message_ts: string;
    sender: string;
    sender_name: string;
    from_me: boolean;
    group_id: string;
    group_name: string;
    body: string;
    has_media: boolean;
  }) {
    if (msg.group_id && msg.group_name) {
      await this.upsertGroups([{ id: msg.group_id, name: msg.group_name }]).catch(() => {});
    }
    await getBotSupabase().from('bot_messages').upsert(msg, { onConflict: 'id' });
  },

  async getMessageById(id: string): Promise<{
    id: string;
    sender: string;
    sender_name: string;
    from_me: boolean;
    group_id: string;
    group_name: string;
    body: string;
    has_media: boolean;
  } | null> {
    if (!id) return null;
    const { data } = await getBotSupabase().from('bot_messages').select('*').eq('id', id).maybeSingle();
    return data || null;
  },

  async getLatestMessageForGroup(groupId: string) {
    const { data } = await getBotSupabase()
      .from('bot_messages')
      .select('*')
      .eq('group_id', groupId)
      .order('message_ts', { ascending: false })
      .limit(1)
      .maybeSingle();
    return data || null;
  },

  async getMessagesByGroupSince(groupId: string, sinceIso: string) {
    const { data } = await getBotSupabase()
      .from('bot_messages')
      .select('*')
      .eq('group_id', groupId)
      .gte('message_ts', sinceIso)
      .order('message_ts', { ascending: true })
      .limit(1500);
    return data || [];
  },

  // ---------------- ORDERS ----------------
  async getOrders(): Promise<BotOrder[]> {
    return fetchAllOrderedRows<BotOrder>('bot_orders', 'message_ts');
  },

  async findOrderByMessageId(msgId: string): Promise<BotOrder | null> {
    if (!msgId) return null;
    const { data } = await getBotSupabase()
      .from('bot_orders')
      .select('*')
      .or(`part1_msg_id.eq.${msgId},part2_msg_id.eq.${msgId}`)
      .limit(1)
      .maybeSingle();
    return (data as BotOrder) || null;
  },

  async findRecentOrderBySender(sender: string, withinMinutes = 60): Promise<BotOrder | null> {
    const since = new Date(Date.now() - withinMinutes * 60 * 1000).toISOString();
    const { data } = await getBotSupabase()
      .from('bot_orders')
      .select('*')
      .eq('sender', sender)
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    return (data as BotOrder) || null;
  },

  async findPendingIncompleteOrderBySender(sender: string, refTimestampIso: string): Promise<BotOrder | null> {
    const refMs = new Date(refTimestampIso).getTime();
    const minIso = new Date(refMs - 45 * 60 * 1000).toISOString();
    const { data } = await getBotSupabase()
      .from('bot_orders')
      .select('*')
      .eq('sender', sender)
      .eq('is_complete', false)
      .gte('message_ts', minIso)
      .lte('message_ts', refTimestampIso)
      .order('message_ts', { ascending: false })
      .limit(1)
      .maybeSingle();
    return (data as BotOrder) || null;
  },

  async saveOrder(order: Partial<BotOrder> & { message_ts: string }): Promise<BotOrder> {
    const sb = getBotSupabase();
    // 1. Check existing by message IDs first
    if (order.part1_msg_id) {
      const existing = await this.findOrderByMessageId(order.part1_msg_id);
      if (existing) {
        const preservedStatus =
          existing.status === 'تم التسليم' || existing.status === 'ملغي'
            ? existing.status
            : order.status || existing.status;
        return (await this.updateOrder(existing.id, { ...order, status: preservedStatus })) || existing;
      }
    }

    // 2. Check same-day duplicate raw_part1 or "تعديل" same customer/phone
    const d = new Date(order.message_ts);
    const dayStart = new Date(d.getTime() - 16 * 60 * 60 * 1000).toISOString();
    const dayEnd = new Date(d.getTime() + 16 * 60 * 60 * 1000).toISOString();
    const { data: nearby } = await sb
      .from('bot_orders')
      .select('*')
      .gte('message_ts', dayStart)
      .lte('message_ts', dayEnd);

    const nearbyOrders = (nearby || []) as BotOrder[];
    const targetDateStr = order.message_date || formatCairoDate(d);
    const duplicate = nearbyOrders.find((o) => {
      if (order.raw_part1 && o.raw_part1 && o.message_date === targetDateStr && o.raw_part1.trim() === order.raw_part1.trim()) {
        return true;
      }
      if (order.raw_part1 && /^\s*(?:تعديل|تحديث|تغيير)(?=\s|$|[:/\-])/i.test(order.raw_part1) && o.message_date === targetDateStr) {
        const samePhone = Boolean(order.phone && o.phone && o.phone === order.phone);
        const normNew = normalizeAlef((order.customer_name || '').trim().toLowerCase());
        const normOld = normalizeAlef((o.customer_name || '').trim().toLowerCase());
        const sameCust = Boolean(normNew && normOld && (normNew === normOld || normNew.includes(normOld) || normOld.includes(normNew)));
        if (samePhone || sameCust) return true;
      }
      const diffMs = Math.abs(new Date(o.message_ts).getTime() - d.getTime());
      if (
        diffMs <= 10 * 60 * 1000 &&
        order.phone &&
        o.phone === order.phone &&
        order.customer_name &&
        o.customer_name === order.customer_name
      ) {
        return true;
      }
      return false;
    });

    if (duplicate) {
      const preservedStatus =
        duplicate.status === 'تم التسليم' || duplicate.status === 'ملغي'
          ? duplicate.status
          : order.status || duplicate.status;
      return (await this.updateOrder(duplicate.id, { ...order, status: preservedStatus })) || duplicate;
    }

    const existingIds = new Set(nearbyOrders.map((o) => o.id));
    const newId = order.id || generateOrderId(d, existingIds);

    const row = {
      id: newId,
      message_ts: d.toISOString(),
      message_date: order.message_date || formatCairoDate(d),
      message_time: order.message_time || formatCairoTime(d),
      status: order.status || 'قيد التشغيل',
      sender: order.sender || '',
      sender_name: order.sender_name || '',
      group_id: order.group_id || '',
      group_name: order.group_name || 'طلبيات وسط الدلتا',
      customer_name: order.customer_name || order.shop_name || '',
      shop_name: order.shop_name || '',
      phone: order.phone || '',
      address: order.address || '',
      order_date: order.order_date || '',
      items: order.items || [],
      weight: order.weight || '',
      texture: order.texture || '',
      gifts: order.gifts || [],
      shipping_notes: order.shipping_notes || [],
      notes: order.notes || [],
      collection_amount: Number(order.collection_amount) || 0,
      raw_part1: order.raw_part1 || '',
      raw_part2: order.raw_part2 || '',
      part1_msg_id: order.part1_msg_id || null,
      part2_msg_id: order.part2_msg_id || null,
      is_complete: Boolean(order.is_complete),
      needs_review: Boolean(order.needs_review),
      ai_parsed: Boolean(order.ai_parsed),
      ai_confidence: order.ai_confidence ?? null,
      is_edited: Boolean(order.is_edited),
      edited_at: order.edited_at || null,
      edit_history: order.edit_history || [],
    };

    const { data, error } = await sb.from('bot_orders').upsert(row, { onConflict: 'id' }).select('*').single();
    if (error) throw error;
    return data as BotOrder;
  },

  async updateOrder(id: string, patch: Partial<BotOrder>): Promise<BotOrder | null> {
    const cleanPatch = { ...patch };
    delete cleanPatch.id;
    const { data, error } = await getBotSupabase()
      .from('bot_orders')
      .update(cleanPatch)
      .eq('id', id)
      .select('*')
      .maybeSingle();
    if (error) throw error;
    return (data as BotOrder) || null;
  },

  async deleteOrder(id: string): Promise<boolean> {
    const { data: target } = await getBotSupabase()
      .from('bot_orders')
      .select('part1_msg_id, part2_msg_id')
      .eq('id', id)
      .maybeSingle();
    if (target) {
      await this.markDeletedMsgIds([target.part1_msg_id, target.part2_msg_id]);
    }
    const { error } = await getBotSupabase().from('bot_orders').delete().eq('id', id);
    if (error) throw error;
    return true;
  },

  // ---------------- PENDING ORDERS (DB-PERSISTED) ----------------
  async upsertPendingOrder(entry: {
    part1_msg_id: string;
    sender: string;
    sender_name: string;
    group_id: string;
    group_name: string;
    message_ts: string;
    message_date: string;
    message_time: string;
    parsed_data: Record<string, unknown>;
    is_history: boolean;
    expires_at: string;
  }) {
    const { error } = await getBotSupabase().from('bot_pending_orders').upsert(entry, { onConflict: 'part1_msg_id' });
    if (error) throw error;
  },

  async getPendingOrderById(part1MsgId: string) {
    const { data } = await getBotSupabase()
      .from('bot_pending_orders')
      .select('*')
      .eq('part1_msg_id', part1MsgId)
      .maybeSingle();
    return data || null;
  },

  async getLatestPendingOrderBySender(sender: string) {
    const { data } = await getBotSupabase()
      .from('bot_pending_orders')
      .select('*')
      .eq('sender', sender)
      .order('message_ts', { ascending: false })
      .limit(1)
      .maybeSingle();
    return data || null;
  },

  async getExpiredPendingOrders(nowIso = new Date().toISOString()) {
    const { data } = await getBotSupabase()
      .from('bot_pending_orders')
      .select('*')
      .lte('expires_at', nowIso)
      .order('message_ts', { ascending: true });
    return data || [];
  },

  async deletePendingOrder(part1MsgId: string) {
    await getBotSupabase().from('bot_pending_orders').delete().eq('part1_msg_id', part1MsgId);
  },

  // ---------------- TRANSFERS ----------------
  async getTransfers(): Promise<BotTransfer[]> {
    return fetchAllOrderedRows<BotTransfer>('bot_transfers', 'message_ts');
  },

  async findTransferByMessageId(msgId: string): Promise<BotTransfer | null> {
    if (!msgId) return null;
    const { data } = await getBotSupabase()
      .from('bot_transfers')
      .select('*')
      .eq('whatsapp_msg_id', msgId)
      .maybeSingle();
    return (data as BotTransfer) || null;
  },

  async findRecentTransferBySender(sender: string, withinMinutes = 60): Promise<BotTransfer | null> {
    const since = new Date(Date.now() - withinMinutes * 60 * 1000).toISOString();
    const { data } = await getBotSupabase()
      .from('bot_transfers')
      .select('*')
      .eq('sender', sender)
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    return (data as BotTransfer) || null;
  },

  async findRecentTransferByCustomer(
    customerName: string,
    messageTsIso: string,
    withinMinutes = 10
  ): Promise<BotTransfer | null> {
    const normTarget = normalizeArabicName(customerName);
    if (!normTarget || normTarget.length < 3) return null;
    const baseMs = new Date(messageTsIso).getTime() || Date.now();
    const since = new Date(baseMs - withinMinutes * 60 * 1000).toISOString();
    const until = new Date(baseMs + 2 * 60 * 1000).toISOString();
    const { data } = await getBotSupabase()
      .from('bot_transfers')
      .select('*')
      .neq('status', 'ملغي')
      .gte('message_ts', since)
      .lte('message_ts', until)
      .order('message_ts', { ascending: false })
      .limit(30);
    for (const row of (data || []) as BotTransfer[]) {
      const rn = normalizeArabicName(row.customer_name || '');
      if (rn && (rn === normTarget || rn.includes(normTarget) || normTarget.includes(rn))) {
        return row;
      }
    }
    return null;
  },

  async saveTransfer(trf: Partial<BotTransfer> & { message_ts: string; amount: number }): Promise<BotTransfer> {
    const sb = getBotSupabase();
    if (trf.whatsapp_msg_id) {
      const existing = await this.findTransferByMessageId(trf.whatsapp_msg_id);
      if (existing) {
        return (await this.updateTransfer(existing.id, trf)) || existing;
      }
    }

    const d = new Date(trf.message_ts);
    const normDate =
      trf.message_date && /^\d{2}\/\d{2}\/\d{4}$/.test(trf.message_date) ? trf.message_date : formatCairoDate(d);

    // Check 3-minute duplicate
    const winStart = new Date(d.getTime() - 3 * 60 * 1000).toISOString();
    const winEnd = new Date(d.getTime() + 3 * 60 * 1000).toISOString();
    const { data: recentSame } = await sb
      .from('bot_transfers')
      .select('*')
      .gte('message_ts', winStart)
      .lte('message_ts', winEnd);

    const dup = ((recentSame || []) as BotTransfer[]).find(
      (t) =>
        (trf.raw_text && t.raw_text && t.raw_text.trim() === trf.raw_text.trim()) ||
        (trf.customer_name && t.customer_name === trf.customer_name && Math.abs(Number(t.amount) - Number(trf.amount)) < 0.01)
    );
    if (dup) {
      return (await this.updateTransfer(dup.id, trf)) || dup;
    }

    // Fetch existing IDs for the date tag to avoid collisions
    const ddmm = normDate.split('/').slice(0, 2).join('');
    const { data: dayRows } = await sb.from('bot_transfers').select('id').ilike('id', `%-${ddmm}-%`);
    const existingIds = new Set((dayRows || []).map((r: { id: string }) => r.id));

    const methodTag = getMethodTag(trf.method_key || '', trf.method || '', trf.channel || '');
    const smartId = trf.id || generateSmartFinancialId('IN', methodTag, d, existingIds, normDate);

    let cleanMethod = trf.method || 'فودافون كاش';
    if (cleanMethod.includes('انستا') || cleanMethod.includes('InstaPay')) cleanMethod = 'إنستاباي';

    const row = {
      id: smartId,
      message_ts: d.toISOString(),
      message_date: normDate,
      message_time: trf.message_time || formatCairoTime(d),
      status: trf.status || 'معتمد',
      needs_review: Boolean(trf.needs_review),
      sender: trf.sender || '',
      sender_name: trf.sender_name || '',
      group_id: trf.group_id || '',
      group_name: trf.group_name || 'تحويلات وسط الدلتا',
      customer_name: (trf.customer_name || '').replace(/^<image omitted>\s*/i, '').trim(),
      amount: Number(trf.amount) || 0,
      method: cleanMethod,
      method_key: trf.method_key || '',
      recipient: trf.recipient || 'محفظة المكتب',
      account_type: trf.account_type || 'فرع',
      channel: trf.channel || '',
      purpose: trf.purpose || '',
      raw_text: trf.raw_text || '',
      whatsapp_msg_id: trf.whatsapp_msg_id || null,
      has_media: Boolean(trf.has_media),
      notes: trf.notes || [],
      is_edited: Boolean(trf.is_edited),
      edited_at: trf.edited_at || null,
      edit_history: trf.edit_history || [],
    };

    const { data, error } = await sb.from('bot_transfers').insert(row).select('*').single();
    if (error) throw error;
    return data as BotTransfer;
  },

  async updateTransfer(id: string, patch: Partial<BotTransfer>): Promise<BotTransfer | null> {
    const cleanPatch = { ...patch };
    delete cleanPatch.id;
    const { data, error } = await getBotSupabase()
      .from('bot_transfers')
      .update(cleanPatch)
      .eq('id', id)
      .select('*')
      .maybeSingle();
    if (error) throw error;
    return (data as BotTransfer) || null;
  },

  async deleteTransfer(id: string): Promise<boolean> {
    const { data: target } = await getBotSupabase()
      .from('bot_transfers')
      .select('whatsapp_msg_id')
      .eq('id', id)
      .maybeSingle();
    if (target?.whatsapp_msg_id) {
      await this.markDeletedMsgIds([target.whatsapp_msg_id]);
    }
    const { error } = await getBotSupabase().from('bot_transfers').delete().eq('id', id);
    if (error) throw error;
    return true;
  },

  // ---------------- OUTFLOWS ----------------
  async getOutflows(): Promise<BotOutflow[]> {
    return fetchAllOrderedRows<BotOutflow>('bot_outflows', 'message_ts');
  },

  async findOutflowByMessageId(msgId: string): Promise<BotOutflow | null> {
    if (!msgId) return null;
    const { data } = await getBotSupabase()
      .from('bot_outflows')
      .select('*')
      .eq('whatsapp_msg_id', msgId)
      .maybeSingle();
    return (data as BotOutflow) || null;
  },

  async hasRecentDuplicateOutflow(amount: number, beneficiary: string, messageTsIso: string): Promise<boolean> {
    const refMs = new Date(messageTsIso).getTime();
    const minIso = new Date(refMs - 20 * 60 * 1000).toISOString();
    const maxIso = new Date(refMs + 20 * 60 * 1000).toISOString();
    const { data } = await getBotSupabase()
      .from('bot_outflows')
      .select('amount, beneficiary')
      .gte('message_ts', minIso)
      .lte('message_ts', maxIso);

    const newBen = (beneficiary || '').trim().toLowerCase();
    return (data || []).some((o: { amount: number; beneficiary: string }) => {
      if (Math.abs(Number(o.amount) - amount) > 0.01) return false;
      const oBen = (o.beneficiary || '').trim().toLowerCase();
      if (newBen && oBen && newBen !== oBen) return false;
      return true;
    });
  },

  async saveOutflow(outflow: Partial<BotOutflow> & { message_ts: string; amount: number }): Promise<BotOutflow> {
    const sb = getBotSupabase();
    if (outflow.whatsapp_msg_id) {
      const existing = await this.findOutflowByMessageId(outflow.whatsapp_msg_id);
      if (existing) return existing;
    }

    const d = new Date(outflow.message_ts);
    const normDate = outflow.date && /^\d{2}\/\d{2}\/\d{4}$/.test(outflow.date) ? outflow.date : formatCairoDate(d);
    const ddmm = normDate.split('/').slice(0, 2).join('');
    const { data: dayRows } = await sb.from('bot_outflows').select('id').ilike('id', `%-${ddmm}-%`);
    const existingIds = new Set((dayRows || []).map((r: { id: string }) => r.id));

    const methodTag = getMethodTag(outflow.method_key || '', outflow.type || outflow.method || '', outflow.channel || '');
    const smartId = outflow.id || generateSmartFinancialId('OUT', methodTag, d, existingIds, normDate);

    const row = {
      id: smartId,
      message_ts: d.toISOString(),
      date: normDate,
      time: outflow.time || formatCairoTime(d),
      type: outflow.type || 'تحويل فودافون كاش للمصنع',
      beneficiary: outflow.beneficiary || 'المصنع',
      amount: Number(outflow.amount) || 0,
      method: outflow.method || '',
      method_key: outflow.method_key || '',
      channel: outflow.channel || 'محفظة كاش المكتب (01015013929 / 01010632760)',
      sender: outflow.sender || 'إدخال يدوي',
      whatsapp_msg_id: outflow.whatsapp_msg_id || null,
      has_receipt: Boolean(outflow.has_receipt),
      notes: outflow.notes || '',
      is_edited: Boolean(outflow.is_edited),
      edited_at: outflow.edited_at || null,
      edit_history: outflow.edit_history || [],
    };

    const { data, error } = await sb.from('bot_outflows').insert(row).select('*').single();
    if (error) throw error;
    return data as BotOutflow;
  },

  async updateOutflow(id: string, patch: Partial<BotOutflow>): Promise<BotOutflow | null> {
    const cleanPatch = { ...patch };
    delete cleanPatch.id;
    const { data, error } = await getBotSupabase()
      .from('bot_outflows')
      .update(cleanPatch)
      .eq('id', id)
      .select('*')
      .maybeSingle();
    if (error) throw error;
    return (data as BotOutflow) || null;
  },

  async deleteOutflow(id: string): Promise<boolean> {
    const { data: target } = await getBotSupabase()
      .from('bot_outflows')
      .select('whatsapp_msg_id')
      .eq('id', id)
      .maybeSingle();
    if (target?.whatsapp_msg_id) {
      await this.markDeletedMsgIds([target.whatsapp_msg_id]);
    }
    const { error } = await getBotSupabase().from('bot_outflows').delete().eq('id', id);
    if (error) throw error;
    return true;
  },

  // ---------------- RECEIPT AUDITS & STORAGE ----------------
  async uploadReceiptToStorage(fileKey: string, buffer: Buffer, mimeType: string): Promise<string> {
    const m = (mimeType || 'image/jpeg').toLowerCase();
    const ext = m.includes('pdf') ? 'pdf' : m.includes('png') ? 'png' : m.includes('webp') ? 'webp' : 'jpg';
    const ym = formatCairoDate(new Date()).split('/').reverse().slice(0, 2).join('-');
    const safeName = `${String(fileKey || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '')}.${ext}`;
    const storagePath = `${ym}/${safeName}`;

    const { error } = await getBotSupabase().storage.from('receipts').upload(storagePath, buffer, {
      contentType: mimeType || 'image/jpeg',
      upsert: true,
    });
    if (error) throw error;
    return storagePath;
  },

  async createReceiptSignedUrl(storagePath: string, expiresInSec = 3600): Promise<string | null> {
    if (!storagePath) return null;
    const { data, error } = await getBotSupabase().storage
      .from('receipts')
      .createSignedUrl(storagePath, expiresInSec);
    if (error) return null;
    return data?.signedUrl || null;
  },

  async findReceiptAuditByRef(referenceNumber: string): Promise<BotReceiptAudit | null> {
    const clean = (referenceNumber || '').trim();
    if (clean.length < 5) return null;
    const { data } = await getBotSupabase()
      .from('bot_receipt_audits')
      .select('*')
      .eq('reference_number', clean)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    return (data as BotReceiptAudit) || null;
  },

  async saveReceiptAudit(audit: Partial<BotReceiptAudit>): Promise<BotReceiptAudit> {
    const sb = getBotSupabase();
    const id = audit.id || `RCP-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const cleanMsgId = String(audit.whatsapp_msg_id || '').trim() || null;
    const row = {
      id,
      whatsapp_msg_id: cleanMsgId,
      linked_record_id: audit.linked_record_id || '',
      linked_record_type: audit.linked_record_type || '',
      date: audit.date || formatCairoDate(new Date()),
      time: audit.time || formatCairoTime(new Date()),
      sender_name: audit.sender_name || '',
      storage_path: audit.storage_path || '',
      mime_type: audit.mime_type || 'image/jpeg',
      reference_number: audit.reference_number || (audit.vision?.referenceNumber || '').trim(),
      text_data: audit.text_data || {},
      vision: audit.vision || {},
      audit_status: audit.audit_status || 'pending',
      issues: audit.issues || [],
      resolved: Boolean(audit.resolved),
      resolved_note: audit.resolved_note || '',
    };

    // Check existing row by whatsapp_msg_id first because uq_bot_receipt_audits_msg_id is a
    // partial unique index and PostgREST ON CONFLICT (whatsapp_msg_id) fails with Postgres 42P10.
    if (cleanMsgId) {
      const existing = await this.findReceiptAuditByMsgId(cleanMsgId);
      if (existing) {
        const updated = await this.updateReceiptAudit(existing.id, {
          ...row,
          id: existing.id,
        });
        if (updated) return updated;
      }
    }

    const { data, error } = await sb
      .from('bot_receipt_audits')
      .upsert(row, { onConflict: 'id' })
      .select('*')
      .single();

    if (error) {
      // Handle rare concurrent insert race on uq_bot_receipt_audits_msg_id (23505)
      if (cleanMsgId && (error as { code?: string }).code === '23505') {
        const raced = await this.findReceiptAuditByMsgId(cleanMsgId);
        if (raced) {
          const updated = await this.updateReceiptAudit(raced.id, {
            ...row,
            id: raced.id,
          });
          if (updated) return updated;
        }
      }
      throw error;
    }
    return data as BotReceiptAudit;
  },

  async findReceiptAuditByMsgId(msgId: string): Promise<BotReceiptAudit | null> {
    if (!msgId) return null;
    const { data } = await getBotSupabase()
      .from('bot_receipt_audits')
      .select('*')
      .eq('whatsapp_msg_id', msgId)
      .maybeSingle();
    return (data as BotReceiptAudit) || null;
  },

  async getReceiptAuditById(id: string): Promise<BotReceiptAudit | null> {
    const { data } = await getBotSupabase().from('bot_receipt_audits').select('*').eq('id', id).maybeSingle();
    return (data as BotReceiptAudit) || null;
  },

  async updateReceiptAudit(id: string, patch: Partial<BotReceiptAudit>): Promise<BotReceiptAudit | null> {
    const cleanPatch = { ...patch };
    delete cleanPatch.id;
    const { data, error } = await getBotSupabase()
      .from('bot_receipt_audits')
      .update(cleanPatch)
      .eq('id', id)
      .select('*')
      .maybeSingle();
    if (error) throw error;
    return (data as BotReceiptAudit) || null;
  },

  async getOrderById(id: string): Promise<BotOrder | null> {
    const { data } = await getBotSupabase().from('bot_orders').select('*').eq('id', id).maybeSingle();
    return (data as BotOrder) || null;
  },

  async getTransferById(id: string): Promise<BotTransfer | null> {
    const { data } = await getBotSupabase().from('bot_transfers').select('*').eq('id', id).maybeSingle();
    return (data as BotTransfer) || null;
  },

  async getOutflowById(id: string): Promise<BotOutflow | null> {
    const { data } = await getBotSupabase().from('bot_outflows').select('*').eq('id', id).maybeSingle();
    return (data as BotOutflow) || null;
  },

  // ---------------- AUDIT METADATA (ALIASES, RESOLUTIONS, DISMISSED, ERP RETURNS CACHE) ----------------
  async getAuditAliases(): Promise<Record<string, CustomerAliasEntry>> {
    const row = await this.getMonthlyOpening('__audit_customer_aliases__');
    return (row?.balances || {}) as Record<string, CustomerAliasEntry>;
  },

  async saveAuditAlias(
    botNameNorm: string,
    entry: CustomerAliasEntry
  ): Promise<Record<string, CustomerAliasEntry>> {
    const current = await this.getAuditAliases();
    current[botNameNorm] = entry;
    await getBotSupabase()
      .from('bot_monthly_openings')
      .upsert(
        { period_ym: '__audit_customer_aliases__', locked_at: new Date().toISOString(), balances: current },
        { onConflict: 'period_ym' }
      );
    return current;
  },

  async saveAuditAliasesBulk(
    entries: Array<{ key: string; entry: CustomerAliasEntry }>
  ): Promise<Record<string, CustomerAliasEntry>> {
    const current = await this.getAuditAliases();
    for (const item of entries) {
      if (item.key && item.entry?.erpName) {
        current[item.key] = item.entry;
      }
    }
    await getBotSupabase()
      .from('bot_monthly_openings')
      .upsert(
        { period_ym: '__audit_customer_aliases__', locked_at: new Date().toISOString(), balances: current },
        { onConflict: 'period_ym' }
      );
    return current;
  },

  async deleteAuditAlias(botNameNorm: string): Promise<Record<string, CustomerAliasEntry>> {
    const current = await this.getAuditAliases();
    delete current[botNameNorm];
    await getBotSupabase()
      .from('bot_monthly_openings')
      .upsert(
        { period_ym: '__audit_customer_aliases__', locked_at: new Date().toISOString(), balances: current },
        { onConflict: 'period_ym' }
      );
    return current;
  },

  async getAuditResolutions(): Promise<Record<string, AuditResolutionEntry>> {
    const row = await this.getMonthlyOpening('__audit_resolved_items__');
    return (row?.balances || {}) as Record<string, AuditResolutionEntry>;
  },

  async saveAuditResolution(
    auditKey: string,
    note: string
  ): Promise<Record<string, AuditResolutionEntry>> {
    const current = await this.getAuditResolutions();
    current[auditKey] = { key: auditKey, note: note || 'تمت المراجعة والتحقق', resolvedAt: new Date().toISOString() };
    await getBotSupabase()
      .from('bot_monthly_openings')
      .upsert(
        { period_ym: '__audit_resolved_items__', locked_at: new Date().toISOString(), balances: current },
        { onConflict: 'period_ym' }
      );
    return current;
  },

  async deleteAuditResolution(auditKey: string): Promise<Record<string, AuditResolutionEntry>> {
    const current = await this.getAuditResolutions();
    delete current[auditKey];
    await getBotSupabase()
      .from('bot_monthly_openings')
      .upsert(
        { period_ym: '__audit_resolved_items__', locked_at: new Date().toISOString(), balances: current },
        { onConflict: 'period_ym' }
      );
    return current;
  },

  async getAuditDismissed(): Promise<Record<string, AuditDismissedEntry>> {
    const row = await this.getMonthlyOpening('__audit_dismissed_items__');
    return (row?.balances || {}) as Record<string, AuditDismissedEntry>;
  },

  async saveAuditDismissed(
    auditKey: string,
    note = '',
    dismissedBy = 'Admin'
  ): Promise<Record<string, AuditDismissedEntry>> {
    return this.saveAuditDismissedBulk([auditKey], note, dismissedBy);
  },

  async saveAuditDismissedBulk(
    auditKeys: string[],
    note = '',
    dismissedBy = 'Admin'
  ): Promise<Record<string, AuditDismissedEntry>> {
    const current = await this.getAuditDismissed();
    const nowIso = new Date().toISOString();
    for (const rawKey of auditKeys || []) {
      const k = String(rawKey || '').trim();
      if (!k) continue;
      current[k] = {
        key: k,
        note: String(note || '').trim(),
        dismissedAt: nowIso,
        dismissedBy: String(dismissedBy || 'Admin'),
      };
    }
    await getBotSupabase()
      .from('bot_monthly_openings')
      .upsert(
        { period_ym: '__audit_dismissed_items__', locked_at: nowIso, balances: current },
        { onConflict: 'period_ym' }
      );
    return current;
  },

  async deleteAuditDismissed(auditKey: string): Promise<Record<string, AuditDismissedEntry>> {
    const current = await this.getAuditDismissed();
    delete current[auditKey];
    await getBotSupabase()
      .from('bot_monthly_openings')
      .upsert(
        { period_ym: '__audit_dismissed_items__', locked_at: new Date().toISOString(), balances: current },
        { onConflict: 'period_ym' }
      );
    return current;
  },

  async getCachedErpReturns(): Promise<ErpReturn[]> {
    const row = await this.getMonthlyOpening('__erp_returns_cache__');
    const payload = (row?.balances || {}) as { items?: ErpReturn[] };
    return Array.isArray(payload.items) ? payload.items : [];
  },

  async saveCachedErpReturns(items: ErpReturn[], erpLastSyncAt: string | null): Promise<void> {
    await getBotSupabase()
      .from('bot_monthly_openings')
      .upsert(
        {
          period_ym: '__erp_returns_cache__',
          locked_at: new Date().toISOString(),
          erp_last_sync_at: erpLastSyncAt,
          balances: { items },
        },
        { onConflict: 'period_ym' }
      );
  },

  async getReceiptAudits(limit = 500): Promise<BotReceiptAudit[]> {
    const { data, error } = await getBotSupabase()
      .from('bot_receipt_audits')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw error;
    return (data || []) as BotReceiptAudit[];
  },

  async getArbitrationLog(): Promise<ArbitrationDecisionRecord[]> {
    const row = await this.getMonthlyOpening('__audit_arbitration_log__');
    const payload = (row?.balances || {}) as { items?: ArbitrationDecisionRecord[] };
    return Array.isArray(payload.items) ? payload.items : [];
  },

  async appendArbitrationDecision(decision: ArbitrationDecisionRecord): Promise<ArbitrationDecisionRecord[]> {
    const current = await this.getArbitrationLog();
    const next = [decision, ...current].slice(0, 2000);
    await getBotSupabase()
      .from('bot_monthly_openings')
      .upsert(
        {
          period_ym: '__audit_arbitration_log__',
          locked_at: new Date().toISOString(),
          balances: { items: next },
        },
        { onConflict: 'period_ym' }
      );
    return next;
  },

  async deleteArbitrationDecision(id: string): Promise<{ removed: ArbitrationDecisionRecord | null; items: ArbitrationDecisionRecord[] }> {
    const current = await this.getArbitrationLog();
    const removed = current.find((d) => d.id === id) || null;
    const next = current.filter((d) => d.id !== id);
    await getBotSupabase()
      .from('bot_monthly_openings')
      .upsert(
        {
          period_ym: '__audit_arbitration_log__',
          locked_at: new Date().toISOString(),
          balances: { items: next },
        },
        { onConflict: 'period_ym' }
      );
    return { removed, items: next };
  },

  async getSmartAuditRules(): Promise<SmartAuditRules> {
    const row = await this.getMonthlyOpening('__audit_smart_rules__');
    const saved = (row?.balances || {}) as Partial<SmartAuditRules>;
    const defaultKeywords = [
      'كتالوج',
      'كتالوجات',
      'كارتلة',
      'كارتله',
      'كارتلات',
      'عينة',
      'عينه',
      'عينات',
      'هدية',
      'هديه',
      'هدايا',
      'بروشور',
      'ستاند',
      'دعاية',
      'دعايه',
      'بدل تالف',
      'تعويض',
      'مجانا',
      'مجاناً',
      'بدون تحصيل',
    ];
    const defaultIgnoredCounterparties = ['المصنع', 'محمد ابو العز', 'محمد عادل'];
    return {
      amountToleranceEgp:
        typeof saved.amountToleranceEgp === 'number' && saved.amountToleranceEgp >= 0 && saved.amountToleranceEgp <= 500
          ? saved.amountToleranceEgp
          : 10,
      autoExemptFreeOrders: saved.autoExemptFreeOrders !== false,
      freeOrderKeywords:
        Array.isArray(saved.freeOrderKeywords) && saved.freeOrderKeywords.length > 0
          ? saved.freeOrderKeywords
          : defaultKeywords,
      autoMatchDeposits: saved.autoMatchDeposits !== false,
      depositLookbackDays:
        typeof saved.depositLookbackDays === 'number' && saved.depositLookbackDays >= 1
          ? saved.depositLookbackDays
          : 10,
      depositLookaheadDays:
        typeof saved.depositLookaheadDays === 'number' && saved.depositLookaheadDays >= 0
          ? saved.depositLookaheadDays
          : 2,
      ignoreStatusOnlyMismatch: saved.ignoreStatusOnlyMismatch !== false,
      ignoredCounterparties: Array.isArray(saved.ignoredCounterparties)
        ? saved.ignoredCounterparties
        : defaultIgnoredCounterparties,
      dailyDigestEnabled: saved.dailyDigestEnabled !== false,
      dailyDigestHourCairo:
        typeof saved.dailyDigestHourCairo === 'number' && saved.dailyDigestHourCairo >= 0 && saved.dailyDigestHourCairo <= 23
          ? saved.dailyDigestHourCairo
          : 18,
      customRules: Array.isArray(saved.customRules) ? saved.customRules : [],
    };
  },

  async saveSmartAuditRules(patch: Partial<SmartAuditRules>): Promise<SmartAuditRules> {
    const current = await this.getSmartAuditRules();
    const merged: SmartAuditRules = {
      ...current,
      ...patch,
      freeOrderKeywords: Array.isArray(patch.freeOrderKeywords)
        ? Array.from(new Set(patch.freeOrderKeywords.map((k) => String(k || '').trim()).filter(Boolean)))
        : current.freeOrderKeywords,
      ignoredCounterparties: Array.isArray(patch.ignoredCounterparties)
        ? Array.from(new Set(patch.ignoredCounterparties.map((k) => String(k || '').trim()).filter(Boolean)))
        : current.ignoredCounterparties,
      customRules: Array.isArray(patch.customRules) ? patch.customRules : current.customRules,
    };
    await getBotSupabase()
      .from('bot_monthly_openings')
      .upsert(
        {
          period_ym: '__audit_smart_rules__',
          locked_at: new Date().toISOString(),
          balances: merged,
        },
        { onConflict: 'period_ym' }
      );
    return merged;
  },

  async getLastDailyDigestDate(): Promise<string> {
    const row = await this.getMonthlyOpening('__daily_digest_last_sent__');
    const payload = (row?.balances || {}) as { ymd?: string };
    return String(payload.ymd || '');
  },

  async setLastDailyDigestDate(ymd: string): Promise<void> {
    await getBotSupabase()
      .from('bot_monthly_openings')
      .upsert(
        {
          period_ym: '__daily_digest_last_sent__',
          locked_at: new Date().toISOString(),
          balances: { ymd },
        },
        { onConflict: 'period_ym' }
      );
  },

  // ---------------- MONTHLY OPENINGS ----------------
  async getMonthlyOpening(periodYm: string) {
    const { data } = await getBotSupabase()
      .from('bot_monthly_openings')
      .select('*')
      .eq('period_ym', periodYm)
      .maybeSingle();
    return data || null;
  },

  async saveMonthlyOpening(
    periodYm: string,
    balances: Record<string, { id: string; name: string; phone: string; openingBalance: number }>,
    erpLastSyncAt: string | null
  ) {
    const row = {
      period_ym: periodYm,
      locked_at: new Date().toISOString(),
      erp_last_sync_at: erpLastSyncAt,
      balances,
    };
    const { data, error } = await getBotSupabase()
      .from('bot_monthly_openings')
      .upsert(row, { onConflict: 'period_ym' })
      .select('*')
      .single();
    if (error) throw error;
    return data;
  },
};
