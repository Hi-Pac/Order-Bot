import { isBotSupabaseConfigured } from '../worker/src/config/env';
import { getBotSupabase } from '../worker/src/lib/supabase';

const VPS_BASE_URL = (process.argv[2] || 'http://92.5.19.52:3000').replace(/\/+$/, '');

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} failed: HTTP ${res.status}`);
  return (await res.json()) as T;
}

async function batchUpsert(table: string, rows: Record<string, unknown>[], onConflict = 'id', batchSize = 200) {
  const sb = getBotSupabase();
  let uploaded = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    const chunk = rows.slice(i, i + batchSize);
    const { error } = await sb.from(table).upsert(chunk, { onConflict });
    if (error) throw new Error(`Upsert ${table} chunk ${i} failed: ${error.message}`);
    uploaded += chunk.length;
  }
  return uploaded;
}

async function main() {
  if (!isBotSupabaseConfigured()) {
    throw new Error('BOT_SUPABASE_URL and BOT_SUPABASE_SERVICE_ROLE_KEY must be set in worker/.env');
  }

  console.log(`🔄 Fetching latest live data from ${VPS_BASE_URL}...`);
  const [ordersRaw, transfersRaw, outflowsRaw] = await Promise.all([
    fetchJson<Array<Record<string, unknown>>>(`${VPS_BASE_URL}/api/orders`),
    fetchJson<Array<Record<string, unknown>>>(`${VPS_BASE_URL}/api/transfers`),
    fetchJson<Array<Record<string, unknown>>>(`${VPS_BASE_URL}/api/outflows`),
  ]);

  console.log(`📦 Found on VPS: ${ordersRaw.length} orders, ${transfersRaw.length} transfers, ${outflowsRaw.length} outflows`);

  // 1. Orders
  const seenP1 = new Set<string>();
  const orderRows = ordersRaw
    .filter((o) => Boolean(o.id))
    .map((o) => {
      let p1Id = o.part1MessageId ? String(o.part1MessageId).trim() : null;
      if (p1Id && seenP1.has(p1Id)) p1Id = null;
      if (p1Id) seenP1.add(p1Id);
      return {
        id: String(o.id),
        created_at: o.createdAt || o.messageTimestamp || new Date().toISOString(),
        message_ts: o.messageTimestamp || o.createdAt || new Date().toISOString(),
        message_date: o.messageDate || '',
        message_time: o.messageTime || '',
        status: o.status || 'قيد التشغيل',
        sender: o.sender || '',
        sender_name: o.senderName || '',
        group_id: o.groupId || '',
        group_name: o.groupName || 'طلبيات وسط الدلتا',
        customer_name: o.customerName || o.shopName || '',
        shop_name: o.shopName || '',
        phone: o.phone || '',
        address: o.address || '',
        order_date: o.orderDate || '',
        items: Array.isArray(o.items) ? o.items : [],
        weight: o.weight || '',
        texture: o.texture || '',
        gifts: Array.isArray(o.gifts) ? o.gifts : [],
        shipping_notes: Array.isArray(o.shippingNotes) ? o.shippingNotes : [],
        notes: Array.isArray(o.notes) ? o.notes : [],
        collection_amount: Number(o.collectionAmount) || 0,
        raw_part1: o.rawPart1 || '',
        raw_part2: o.rawPart2 || '',
        part1_msg_id: p1Id,
        part2_msg_id: o.part2MessageId ? String(o.part2MessageId) : null,
        is_complete: Boolean(o.isComplete),
        is_edited: Boolean(o.isEdited),
        edited_at: o.editedAt ? String(o.editedAt) : null,
        edit_history: Array.isArray(o.editHistory) ? o.editHistory : [],
      };
    });
  const oCount = await batchUpsert('bot_orders', orderRows);
  console.log(`✅ bot_orders synced: ${oCount}`);

  // 2. Transfers
  const seenTrf = new Set<string>();
  const transferRows = transfersRaw
    .filter((t) => Boolean(t.id) && Number(t.amount) > 0)
    .map((t) => {
      let waId = t.whatsappMsgId ? String(t.whatsappMsgId).trim() : null;
      if (waId && seenTrf.has(waId)) waId = null;
      if (waId) seenTrf.add(waId);
      return {
        id: String(t.id),
        created_at: t.createdAt || t.messageTimestamp || new Date().toISOString(),
        message_ts: t.messageTimestamp || t.createdAt || new Date().toISOString(),
        message_date: t.messageDate || '',
        message_time: t.messageTime || '',
        status: t.status || 'معتمد',
        needs_review: Boolean(t.needsReview),
        sender: t.sender || '',
        sender_name: t.senderName || '',
        group_id: t.groupId || '',
        group_name: t.groupName || 'تحويلات وسط الدلتا',
        customer_name: t.customerName || '',
        amount: Number(t.amount),
        method: t.method || 'فودافون كاش',
        method_key: t.methodKey || '',
        recipient: t.recipient || 'محفظة المكتب',
        account_type: t.accountType || 'فرع',
        channel: t.channel || '',
        purpose: t.purpose || '',
        raw_text: t.rawText || '',
        whatsapp_msg_id: waId,
        has_media: Boolean(t.hasMedia),
        notes: Array.isArray(t.notes) ? t.notes : [],
        is_edited: Boolean(t.isEdited),
        edited_at: t.editedAt ? String(t.editedAt) : null,
        edit_history: Array.isArray(t.editHistory) ? t.editHistory : [],
      };
    });
  const tCount = await batchUpsert('bot_transfers', transferRows);
  console.log(`✅ bot_transfers synced: ${tCount}`);

  // 3. Outflows
  const seenOut = new Set<string>();
  const outflowRows = outflowsRaw
    .filter((o) => Boolean(o.id) && Number(o.amount) > 0)
    .map((o) => {
      let waId = o.whatsappMsgId ? String(o.whatsappMsgId).trim() : null;
      if (waId && seenOut.has(waId)) waId = null;
      if (waId) seenOut.add(waId);
      return {
        id: String(o.id),
        created_at: o.createdAt || o.timestamp || new Date().toISOString(),
        message_ts: o.timestamp || o.createdAt || new Date().toISOString(),
        date: o.date || '',
        time: o.time || '',
        type: o.type || 'تحويل فودافون كاش للمصنع',
        beneficiary: o.beneficiary || 'المصنع',
        amount: Number(o.amount),
        method: o.method || '',
        method_key: o.methodKey || '',
        channel: o.channel || 'محفظة كاش المكتب (01015013929 / 01010632760)',
        sender: o.sender || 'إدخال يدوي',
        whatsapp_msg_id: waId,
        has_receipt: Boolean(o.hasReceipt),
        notes: o.notes || '',
      };
    });
  const outCount = await batchUpsert('bot_outflows', outflowRows);
  console.log(`✅ bot_outflows synced: ${outCount}`);

  console.log('\n🎉 Latest VPS live data synced to Supabase with 0 errors!');
}

main().catch((err) => {
  console.error('❌ VPS sync failed:', err);
  process.exit(1);
});
