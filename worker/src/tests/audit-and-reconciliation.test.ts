import assert from 'node:assert/strict';
import test from 'node:test';
import { computeErpWalletRunningBalances } from '../lib/erp-client';
import { computeCrossAudit } from '../services/audit-engine';
import { computeReconciliation, normalizePeriodYm } from '../services/reconciliation';
import { BotOrder, BotOutflow, BotTransfer, ErpSyncCache } from '../types/models';

const baseOrder = (overrides: Partial<BotOrder>): BotOrder => ({
  id: 'ORD-261201-1000',
  message_ts: '2026-12-01T10:00:00+02:00',
  message_date: '01/12/2026',
  message_time: '10:00:00 AM',
  status: 'قيد التشغيل',
  sender: 'u1',
  sender_name: 'Rep',
  group_id: 'g1',
  group_name: 'طلبيات وسط الدلتا',
  customer_name: 'وليد هندي',
  shop_name: '',
  phone: '',
  address: '',
  order_date: '',
  items: [],
  weight: '',
  texture: '',
  gifts: [],
  shipping_notes: [],
  notes: [],
  collection_amount: 4000,
  raw_part1: '',
  raw_part2: '',
  part1_msg_id: null,
  part2_msg_id: null,
  is_complete: true,
  needs_review: false,
  ai_parsed: false,
  ai_confidence: null,
  is_edited: false,
  edited_at: null,
  edit_history: [],
  ...overrides,
});

const baseTransfer = (overrides: Partial<BotTransfer>): BotTransfer => ({
  id: 'IN-VF1-0112-001',
  message_ts: '2026-12-01T14:00:00+02:00',
  message_date: '01/12/2026',
  message_time: '02:00:00 PM',
  status: 'معتمد',
  needs_review: false,
  sender: 'u1',
  sender_name: 'Rep',
  group_id: 'g2',
  group_name: 'تحويلات وسط الدلتا',
  customer_name: 'وليد هندي',
  amount: 2500,
  method: 'فودافون كاش',
  method_key: 'فودافون1',
  recipient: 'فودافون 1',
  account_type: 'محفظة_المكتب_1',
  channel: 'فودافون كاش - خط 1',
  purpose: 'تحصيل',
  raw_text: '',
  whatsapp_msg_id: null,
  has_media: false,
  notes: [],
  is_edited: false,
  edited_at: null,
  edit_history: [],
  ...overrides,
});

const baseOutflow = (overrides: Partial<BotOutflow>): BotOutflow => ({
  id: 'OUT-VF1-0112-001',
  message_ts: '2026-12-01T16:00:00+02:00',
  date: '01/12/2026',
  time: '04:00:00 PM',
  type: 'تحويل فودافون كاش للمصنع',
  beneficiary: 'المصنع',
  amount: 1000,
  method: 'فودافون كاش',
  method_key: 'فودافون1',
  channel: 'محفظة كاش المكتب',
  sender: 'Office',
  whatsapp_msg_id: null,
  has_receipt: false,
  notes: '',
  is_edited: false,
  edited_at: null,
  edit_history: [],
  ...overrides,
});

test('Dynamic monthly reconciliation works for any YYYY-MM period (including 2027-01)', () => {
  assert.equal(normalizePeriodYm('november'), '2026-11');
  assert.equal(normalizePeriodYm('december'), '2026-12');
  assert.equal(normalizePeriodYm('2027-01'), '2027-01');

  const res = computeReconciliation({
    periodYm: '2027-01',
    orders: [
      baseOrder({ id: 'ORD-270105-0900', message_ts: '2027-01-05T09:00:00+02:00', customer_name: 'أحمد سمير', collection_amount: 3000 }),
      baseOrder({ id: 'ORD-261215-0900', message_ts: '2026-12-15T09:00:00+02:00', customer_name: 'أحمد سمير', collection_amount: 9999 }),
    ],
    transfers: [
      baseTransfer({ id: 'IN-VF1-0601-001', message_ts: '2027-01-06T12:00:00+02:00', customer_name: 'أحمد سمير', amount: 1500 }),
    ],
    erpCustomers: [{ id: 'c1', name: 'احمد سمير', phone: '01000000001', current_balance: 500 }],
    openingBalances: { c1: { id: 'c1', name: 'احمد سمير', phone: '01000000001', openingBalance: 1000 } },
    lockedAt: '2027-01-01T00:00:00Z',
    erpLastSyncAt: '2027-01-06T12:00:00Z',
    useOpeningSnapshot: true,
  });

  assert.equal(res.period, '2027-01');
  assert.equal(res.rows.length, 1);
  // Opening (1000) + Jan Orders (3000) - Jan Transfers (1500) = 2500 (Dec order 9999 excluded!)
  assert.equal(res.rows[0].netBalance, 2500);
});

test('Cross-Audit Radar matches via distributor fallback and uses configurable opening balance', () => {
  const erpCache: ErpSyncCache = {
    last_sync_at: '2026-12-02T10:00:00Z',
    customers: [{ id: 'dist1', name: 'احمد عادل النمر', current_balance: 0 }],
    products: [],
    in_progress_invoices: [],
    recent_invoices: [
      {
        id: 'inv1',
        serial: 'INV-101',
        date: '2026-12-02',
        customer_id: 'dist1',
        customer_name: 'احمد عادل النمر',
        net_amount: 3995, // Within ±10 tolerance of 4000
        delivery_status: 'delivered',
        status: 'active',
      },
    ],
    collections: [],
    wallet_ledger: [],
    factory_payments: [],
    office_payments: [],
  };

  const report = computeCrossAudit({
    fromYMD: '2026-12-01',
    toYMD: '2026-12-03',
    orders: [baseOrder({ customer_name: 'وليد هندي', collection_amount: 4000, status: 'تم التسليم' })],
    transfers: [baseTransfer({ amount: 2500, recipient: 'فودافون 1' })],
    outflows: [baseOutflow({ amount: 1000 })],
    erpCache,
    openingBalance: 60000,
    distributorGroups: [{ distributor: 'احمد عادل النمر', subCustomers: ['وليد هندي'] }],
  });

  assert.equal(report.summary.orders.matched, 1);
  // Wallet balance = configurable 60000 + 2500 - 1000 = 61500
  assert.equal(report.summary.wallet.botWalletBalance, 61500);
});

test('ERP wallet running balance and Cross-Audit variance match 100% with openingDate guard', () => {
  const erpLedger = computeErpWalletRunningBalances(
    [
      { id: 'w1', date: '2026-10-20', direction: 'out', amount: 46732.4, balance: 0 },
      { id: 'w2', date: '2026-11-10', direction: 'in', amount: 474985, balance: 0 },
      { id: 'w3', date: '2026-12-01', direction: 'out', amount: 450115, balance: 0 },
    ],
    99049.67
  );
  // Latest ERP entry (index 0) must hold exact live balance: 99049.67 - 46732.4 + 474985 - 450115 = 77187.27
  assert.equal(erpLedger[0].balance, 77187.27);

  const report = computeCrossAudit({
    fromYMD: '2026-11-01',
    toYMD: '2026-12-04',
    orders: [],
    transfers: [
      baseTransfer({ id: 'old', message_ts: '2026-10-15T10:00:00+02:00', amount: 99999 }), // Must be excluded (< 2026-11-01)
      baseTransfer({ id: 't1', message_ts: '2026-11-10T10:00:00+02:00', amount: 471485, recipient: 'فودافون 1' }),
      baseTransfer({ id: 't2', message_ts: '2026-12-03T10:00:00+02:00', amount: 3500, recipient: 'فوادافون 1', account_type: 'أخرى' }),
    ],
    outflows: [
      baseOutflow({ id: 'o1', message_ts: '2026-12-01T10:00:00+02:00', amount: 450115 }),
    ],
    erpCache: {
      last_sync_at: '2026-12-04T12:00:00Z',
      customers: [],
      products: [],
      in_progress_invoices: [],
      recent_invoices: [],
      collections: [],
      wallet_ledger: erpLedger,
      factory_payments: [],
      office_payments: [],
    },
    openingBalance: 52317.27,
    openingDateYMD: '2026-11-01',
    distributorGroups: [],
  });

  assert.equal(report.summary.wallet.botWalletBalance, 77187.27);
  assert.equal(report.summary.wallet.erpLatestWalletBal, 77187.27);
  assert.equal(report.summary.wallet.walletVariance, 0);
});
