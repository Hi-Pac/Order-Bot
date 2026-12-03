import fs from 'fs';
import path from 'path';
import { getBotSupabase } from '../worker/src/lib/supabase';
import { isBotSupabaseConfigured } from '../worker/src/config/env';

const DATA_DIR = path.resolve(__dirname, '../data');

function readJsonFile<T>(filename: string, fallback: T): T {
  const fullPath = path.join(DATA_DIR, filename);
  if (!fs.existsSync(fullPath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(fullPath, 'utf8')) as T;
  } catch (err) {
    console.warn(`⚠️ Could not parse ${filename}:`, err);
    return fallback;
  }
}

async function batchUpsert(table: string, rows: Record<string, unknown>[], onConflict = 'id', batchSize = 200) {
  const sb = getBotSupabase();
  let uploaded = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    const chunk = rows.slice(i, i + batchSize);
    const { error } = await sb.from(table).upsert(chunk, { onConflict });
    if (error) {
      throw new Error(`Upsert into ${table} (chunk ${i}) failed: ${error.message}`);
    }
    uploaded += chunk.length;
  }
  return uploaded;
}

async function main() {
  if (!isBotSupabaseConfigured()) {
    console.error('❌ BOT_SUPABASE_URL and BOT_SUPABASE_SERVICE_ROLE_KEY must be set in worker/.env first!');
    process.exit(1);
  }

  console.log('🚀 Starting idempotent migration from local data/*.json -> New Bot Supabase...\n');

  // 1. Settings
  const cfg = readJsonFile<Record<string, unknown>>('config.json', {});
  const officeWallet = (cfg.officeWallet || {}) as { openingBalance?: number; openingBalanceDate?: string; phones?: string[] };
  await batchUpsert('bot_settings', [
    {
      id: 1,
      orders_group_id: cfg.ordersGroupId || '120363321405550414@g.us',
      orders_group_name: cfg.ordersGroupName || 'طلبيات وسط الدلتا',
      transfers_group_id: cfg.transfersGroupId || '120363381121464534@g.us',
      transfers_group_name: cfg.transfersGroupName || 'تحويلات وسط الدلتا',
      factory_transfers_group_id: cfg.factoryTransfersGroupId || '120363410111094865@g.us',
      factory_transfers_group_name: cfg.factoryTransfersGroupName || 'تحويل فودافون من وسط الدلتا للمصنع',
      enable_bot_replies: cfg.enableBotReplies !== false,
      enable_orders_bot_replies: cfg.enableOrdersBotReplies !== false,
      enable_transfers_bot_replies: cfg.enableTransfersBotReplies !== false,
      office_wallet_opening_balance: Number(officeWallet.openingBalance) || 52317.27,
      office_wallet_opening_date: officeWallet.openingBalanceDate || '2026-11-01',
      office_wallet_phones: officeWallet.phones || ['01015013929', '01010632760'],
      ...(cfg.accounts ? { accounts: cfg.accounts } : {}),
    },
  ]);
  console.log('✅ bot_settings migrated');

  // 2. Orders
  const ordersRaw = readJsonFile<Array<Record<string, unknown>>>('orders.json', []);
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
  const ordersCount = await batchUpsert('bot_orders', orderRows);
  console.log(`✅ bot_orders migrated: ${ordersCount} / ${ordersRaw.length}`);

  // 3. Transfers
  const transfersRaw = readJsonFile<Array<Record<string, unknown>>>('transfers.json', []);
  const seenTrfMsg = new Set<string>();
  const transferRows = transfersRaw
    .filter((t) => Boolean(t.id) && Number(t.amount) > 0)
    .map((t) => {
      let waId = t.whatsappMsgId ? String(t.whatsappMsgId).trim() : null;
      if (waId && seenTrfMsg.has(waId)) waId = null;
      if (waId) seenTrfMsg.add(waId);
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
  const trfCount = await batchUpsert('bot_transfers', transferRows);
  console.log(`✅ bot_transfers migrated: ${trfCount} / ${transfersRaw.length}`);

  // 4. Outflows
  const outflowsRaw = readJsonFile<Array<Record<string, unknown>>>('outflows.json', []);
  const seenOutMsg = new Set<string>();
  const outflowRows = outflowsRaw
    .filter((o) => Boolean(o.id) && Number(o.amount) > 0)
    .map((o) => {
      let waId = o.whatsappMsgId ? String(o.whatsappMsgId).trim() : null;
      if (waId && seenOutMsg.has(waId)) waId = null;
      if (waId) seenOutMsg.add(waId);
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
  console.log(`✅ bot_outflows migrated: ${outCount} / ${outflowsRaw.length}`);

  // 5. Cash Office
  const cashRaw = readJsonFile<Array<Record<string, unknown>>>('cash-office.json', []);
  const cashRows = cashRaw
    .filter((c) => Boolean(c.id))
    .map((c) => ({
      id: String(c.id),
      message_ts: c.timestamp || new Date().toISOString(),
      date: c.date || '',
      time: c.time || '',
      type: c.type || 'نقدي المكتب (خزينة الكاش)',
      amount: Number(c.amount) || 0,
      sender: c.sender || '',
      has_receipt: Boolean(c.hasReceipt),
      notes: c.notes || '',
    }));
  const cashCount = await batchUpsert('bot_cash_office', cashRows);
  console.log(`✅ bot_cash_office migrated: ${cashCount} / ${cashRaw.length}`);

  // 6. Month 12 Opening Balance Snapshot
  const m12 = readJsonFile<{ lockedAt?: string; erpLastSyncAt?: string; balances?: Record<string, unknown> }>(
    'month12_opening.json',
    {}
  );
  if (m12.balances && Object.keys(m12.balances).length > 0) {
    await batchUpsert(
      'bot_monthly_openings',
      [
        {
          period_ym: '2026-12',
          locked_at: m12.lockedAt || new Date().toISOString(),
          erp_last_sync_at: m12.erpLastSyncAt || null,
          balances: m12.balances,
        },
      ],
      'period_ym'
    );
    console.log(`✅ bot_monthly_openings (2026-12) migrated: ${Object.keys(m12.balances).length} customers`);
  }

  console.log('\n🎉 Migration finished cleanly with 0 errors!');
}

main().catch((err) => {
  console.error('❌ Migration failed:', err);
  process.exit(1);
});
