import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanCustomerForMatch, computeErpWalletRunningBalances, findMatchingCustomer } from '../lib/erp-client';
import { computeArbitrationScorecard, detectLearningPlan } from '../services/arbitration';
import { computeCrossAudit, isIgnoredInternalCounterparty, isOfficeWalletTransfer } from '../services/audit-engine';
import {
  discoverDistributorSuggestions,
  findDistributorForCustomer,
  isDistributorCustomer,
  mergeDistributorSubCustomers,
} from '../services/distributors';
import { buildApprovalTelegramHtml } from '../services/hitl-approval';
import { auditOrderPricing } from '../services/order-pricing';
import { computeReconciliation, normalizePeriodYm } from '../services/reconciliation';
import { compareReceiptWithText } from '../services/vision-audit';
import {
  ArbitrationDecisionRecord,
  BotOrder,
  BotOutflow,
  BotReceiptAudit,
  BotTransfer,
  ErpSyncCache,
} from '../types/models';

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

test('Audit Engine V2: Two-Pass prevents greedy stealing, groups split transfers, detects channel/alias/outflows', () => {
  const erpCache: ErpSyncCache = {
    last_sync_at: '2026-12-04T12:00:00Z',
    customers: [
      { id: 'c_emad', name: 'احمد عماد', current_balance: 0 },
      { id: 'c_abd', name: 'محمد عبدالله', current_balance: 0 },
      { id: 'c_youssef', name: 'يوسف طه', current_balance: 0 },
    ],
    products: [],
    in_progress_invoices: [],
    recent_invoices: [
      { id: 'i1', serial: 'INV-30', date: '2026-11-30', customer_id: 'c_emad', customer_name: 'احمد عماد', net_amount: 3459.6, delivery_status: 'delivered', status: 'active' },
      { id: 'i2', serial: 'INV-02', date: '2026-12-02', customer_id: 'c_emad', customer_name: 'احمد عماد', net_amount: 230.64, delivery_status: 'in_progress', status: 'active' },
      { id: 'i3', serial: 'INV-01', date: '2026-12-01', customer_id: 'c_youssef', customer_name: 'يوسف طه', net_amount: 5654.4, delivery_status: 'delivered', status: 'active' },
      { id: 'i4', serial: 'INV-03', date: '2026-12-03', customer_id: 'c_abd', customer_name: 'محمد عبدالله', net_amount: 14558.75, delivery_status: 'in_progress', status: 'active' },
    ],
    collections: [
      { id: 'col1', date: '2026-12-03', customer_id: 'c_abd', customer_name: 'محمد عبدالله', amount: 3550, method: 'vodafone' },
      { id: 'col2', date: '2026-12-03', customer_id: 'c_emad', customer_name: 'احمد عماد', amount: 1500, method: 'cash_factory' },
      { id: 'col3', date: '2026-12-02', customer_id: 'c_youssef', customer_name: 'يوسف طه', amount: 2000, method: 'bank' },
    ],
    wallet_ledger: [
      { id: 'w1', date: '2026-12-01', direction: 'out', amount: 50000, balance: 77187.27, category: 'factory', notes: 'المصنع' },
    ],
    factory_payments: [],
    office_payments: [],
    returns: [],
  };

  const report = computeCrossAudit({
    fromYMD: '2026-11-28',
    toYMD: '2026-12-04',
    orders: [
      // Newer order (4613) MUST NOT steal INV-30 (3459.6) from older exact match (3460)!
      baseOrder({ id: 'ORD-NEW', message_ts: '2026-12-01T10:00:00+02:00', customer_name: 'احمد عماد', collection_amount: 4613, status: 'تم التسليم' }),
      baseOrder({ id: 'ORD-EXACT', message_ts: '2026-11-30T10:00:00+02:00', customer_name: 'احمد عماد', collection_amount: 3460, status: 'تم التسليم' }),
      // Different name, same day & amount -> suggested_match
      baseOrder({ id: 'ORD-ALIAS', message_ts: '2026-12-01T11:00:00+02:00', customer_name: 'محمد الشريف', collection_amount: 5655, status: 'تم التسليم' }),
      // Missing Part 2 amount -> missing_bot_amount
      baseOrder({ id: 'ORD-ZERO', message_ts: '2026-12-03T11:00:00+02:00', customer_name: 'محمد عبدالله', collection_amount: 0, status: 'قيد التشغيل' }),
      // Unmarked cancelled order -> cancelled_unmarked
      baseOrder({ id: 'ORD-LAGHI', message_ts: '2026-12-02T11:00:00+02:00', customer_name: 'عميل تجريبي لاغي', collection_amount: 900, status: 'قيد التشغيل' }),
    ],
    transfers: [
      // Split same-day transfers (3500 + 50 = 3550) must match single ERP collection (3550)!
      baseTransfer({ id: 'T1', message_ts: '2026-12-03T10:00:00+02:00', customer_name: 'محمد عبدالله', amount: 3500, recipient: 'فودافون 1' }),
      baseTransfer({ id: 'T2', message_ts: '2026-12-03T11:00:00+02:00', customer_name: 'محمد عبدالله', amount: 50, recipient: 'فودافون 1' }),
      // Channel mismatch: Bot says Office Wallet (فودافون 1) vs ERP says bank!
      baseTransfer({ id: 'T3', message_ts: '2026-12-02T10:00:00+02:00', customer_name: 'يوسف طه', amount: 2000, recipient: 'فودافون 1' }),
    ],
    outflows: [
      baseOutflow({ id: 'OUT-1', message_ts: '2026-12-01T12:00:00+02:00', amount: 50000 }),
      baseOutflow({ id: 'OUT-EXTRA', message_ts: '2026-12-02T12:00:00+02:00', amount: 7500 }),
    ],
    erpCache,
    openingBalance: 52317.27,
    distributorGroups: [],
    includeCashCollections: false,
  });

  // Verify Two-Pass matched ORD-EXACT with INV-30!
  const exactRow = report.ordersAudit.find((r) => r.botId === 'ORD-EXACT');
  assert.equal(exactRow?.auditStatus, 'matched');
  assert.equal(exactRow?.erpSerial, 'INV-30');

  // Verify suggested_match, missing_bot_amount, cancelled_unmarked
  assert.equal(report.ordersAudit.find((r) => r.botId === 'ORD-ALIAS')?.auditStatus, 'suggested_match');
  assert.equal(report.ordersAudit.find((r) => r.botId === 'ORD-ZERO')?.auditStatus, 'missing_bot_amount');
  assert.equal(report.ordersAudit.find((r) => r.botId === 'ORD-LAGHI')?.auditStatus, 'cancelled_unmarked');

  // Verify grouped transfers matched 3500+50 == 3550, cash_factory excluded, channel_mismatch detected!
  assert.equal(report.summary.transfers.matched, 1);
  assert.equal(report.summary.transfers.channel_mismatch, 1);
  assert.equal(report.summary.transfers.excludedCashCount, 1);

  // Verify Outflows Audit matched 50000 and caught missing 7500 in ERP!
  assert.equal(report.summary.outflows.matched, 1);
  assert.equal(report.summary.outflows.missing_in_erp, 1);
});

test('Vision Receipt Audit catches full channel mismatch and direction conflict', () => {
  const res = compareReceiptWithText(
    {
      isReceipt: true,
      receiptType: 'instapay',
      direction: 'in',
      amount: 5000,
      currency: 'EGP',
      referenceNumber: 'REF123456',
      receiptDateTime: '2026-12-04',
      senderAccount: 'عميل',
      recipientAccount: '01007700721',
      detectedChannel: 'أ/ محمد عادل',
      detectedMethod: 'إنستاباي',
      confidence: 0.98,
      summary: 'تحويل إنستاباي',
    },
    { amount: 5000, method: 'إنستاباي', recipient: 'أ/ محمد أبو العز', recordType: 'outflow' }
  );
  assert.equal(res.auditStatus, 'mismatch');
  assert.ok(res.issues.some((i) => i.includes('اختلاف الحساب المستلم')));
  assert.ok(res.issues.some((i) => i.includes('اتجاه الإيصال')));
});

test('Distributors: prevents generic first-name cross-contamination (Hilmy vs El-Nimr), rolls up Reconciliation, and auto-discovers new distributors', () => {
  const groups = [
    { distributor: 'احمد عادل النمر', subCustomers: ['وليد هندي', 'محمود صبري'] },
    { distributor: 'حلمي', subCustomers: ['م/ احمد عبدالعزيز', 'مجدي بشير', 'م/ محمود'] },
  ];

  // Single-word "م/ محمود" must match Hilmy, NOT El-Nimr's "محمود صبري"!
  assert.equal(findDistributorForCustomer('م/ محمود', groups)?.distributor, 'حلمي');
  // "محمود رضا" and "محمود البقري" must NOT falsely match Hilmy's single-word "م/ محمود"!
  assert.equal(findDistributorForCustomer('م/ محمود رضا', groups), null);
  assert.equal(findDistributorForCustomer('محمود البقري', groups), null);
  // Single-word distributor "حلمي" must NOT match "مصطفى حلمي"!
  assert.equal(isDistributorCustomer('مصطفى حلمي', 'حلمي'), false);
  assert.equal(isDistributorCustomer('حلمي', 'حلمي'), true);

  // Reconciliation rolls sub-customer orders cleanly into parent Distributor account!
  const rec = computeReconciliation({
    periodYm: '2026-12',
    orders: [
      baseOrder({ id: 'O1', message_ts: '2026-12-02T10:00:00+02:00', customer_name: 'م/ محمود', collection_amount: 42780 }),
      baseOrder({ id: 'O2', message_ts: '2026-12-03T10:00:00+02:00', customer_name: 'م/ احمد عبدالعزيز', collection_amount: 10000 }),
    ],
    transfers: [
      baseTransfer({ id: 'T1', message_ts: '2026-12-03T12:00:00+02:00', customer_name: 'حلمي', amount: 50000 }),
    ],
    erpCustomers: [{ id: 'd_hilmy', name: 'حلمي', phone: '01007994631', current_balance: 2780 }],
    openingBalances: { d_hilmy: { id: 'd_hilmy', name: 'حلمي', phone: '01007994631', openingBalance: 0 } },
    lockedAt: '2026-12-01T00:00:00Z',
    erpLastSyncAt: '2026-12-04T00:00:00Z',
    useOpeningSnapshot: true,
    distributorGroups: groups,
  });

  assert.equal(rec.rows.length, 1);
  assert.equal(rec.rows[0].name, 'حلمي');
  assert.equal(rec.rows[0].isDistributor, true);
  assert.equal(rec.rows[0].ordersTotal, 52780);
  assert.equal(rec.rows[0].transfersTotal, 50000);
  assert.equal(rec.rows[0].netBalance, 2780);
  assert.equal(rec.rows[0].subCustomersRolledUp?.length, 2);

  // Auto-Discovery detects a brand-new distributor matching >= 2 distinct non-ERP WhatsApp names
  const suggestions = discoverDistributorSuggestions({
    suggestedRows: [
      { erpCustomerId: 'e_new', erpCustomerName: 'شركة الموزع الجديد', botCustomerRaw: 'م/ كريم فؤاد', botAmount: 15000, ymd: '2026-12-01', isResolved: false },
      { erpCustomerId: 'e_new', erpCustomerName: 'شركة الموزع الجديد', botCustomerRaw: 'ا/ سامي نجيب', botAmount: 22000, ymd: '2026-12-02', isResolved: false },
    ],
    distributorGroups: groups,
    erpCustomers: [{ id: 'e_new', name: 'شركة الموزع الجديد', current_balance: 0 }],
    erpInvoices: [],
  });

  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0].kind, 'new_distributor');
  assert.equal(suggestions[0].erpCustomerName, 'شركة الموزع الجديد');
  assert.equal(suggestions[0].suggestedSubCustomers.length, 2);

  const merged = mergeDistributorSubCustomers(groups, 'حلمي', ['م/ مجدي بشير', 'م/ حسام جديد']);
  const hilmyGroup = merged.find((g) => g.distributor === 'حلمي');
  assert.ok(hilmyGroup?.subCustomers.includes('م/ حسام جديد'));
});

test('HITL Telegram approval card safely escapes HTML and includes clear action context', () => {
  const html = buildApprovalTelegramHtml({
    id: 'AP-123456',
    kind: 'transfer_rejection',
    groupId: '123@g.us',
    groupName: 'تحويلات وسط الدلتا',
    senderName: 'أحمد <موظف>',
    rawMessage: 'وارد 5000 <تجربة>',
    detectedReason: 'طريقة الدفع غير محددة',
    proposedReply: '⚠️ تنبيه: لم يتم تسجيل التحويل',
    telegramChatId: '-1005840304845',
    telegramMessageId: null,
    createdAt: '2026-12-05T06:00:00Z',
    expiresAt: '2026-12-05T10:00:00Z',
    status: 'pending',
    decidedAt: null,
    decidedBy: '',
  });
  assert.ok(html.includes('AP-123456'));
  assert.ok(html.includes('&lt;موظف&gt;'));
  assert.ok(html.includes('طريقة الدفع غير محددة'));
  assert.ok(html.includes('هل هذه مشكلة حقيقية'));
});

test('Cancelled transfers (status === ملغي) are excluded from Audit, Office Wallet, and Reconciliation', () => {
  const activeTransfer = baseTransfer({
    id: 'IN-VF1-0512-001',
    message_ts: '2026-12-05T10:00:00+02:00',
    customer_name: 'وليد هندي',
    amount: 2000,
    recipient: 'فودافون 1',
    status: 'معتمد',
  });
  const cancelledTransfer = baseTransfer({
    id: 'IN-VF1-0512-002',
    message_ts: '2026-12-05T11:00:00+02:00',
    customer_name: 'وليد هندي',
    amount: 9999,
    recipient: 'فودافون 1',
    status: 'ملغي',
  });

  const report = computeCrossAudit({
    fromYMD: '2026-12-01',
    toYMD: '2026-12-06',
    orders: [],
    transfers: [activeTransfer, cancelledTransfer],
    outflows: [],
    erpCache: {
      last_sync_at: '2026-12-06T00:00:00Z',
      customers: [{ id: 'c1', name: 'وليد هندي', current_balance: 0 }],
      products: [],
      in_progress_invoices: [],
      recent_invoices: [],
      collections: [{ id: 'col1', date: '2026-12-05', customer_id: 'c1', customer_name: 'وليد هندي', amount: 2000, method: 'vodafone' }],
      wallet_ledger: [],
      factory_payments: [],
      office_payments: [],
    },
    openingBalance: 10000,
    openingDateYMD: '2026-12-01',
    distributorGroups: [],
  });

  // Wallet must reflect ONLY 10000 + 2000 = 12000 (not +9999)
  assert.equal(report.summary.wallet.botWalletBalance, 12000);
  assert.equal(report.summary.transfers.matched, 1);
  assert.equal(report.transfersAudit.length, 1);

  const rec = computeReconciliation({
    periodYm: '2026-12',
    orders: [baseOrder({ id: 'O1', message_ts: '2026-12-05T09:00:00+02:00', customer_name: 'وليد هندي', collection_amount: 5000 })],
    transfers: [activeTransfer, cancelledTransfer],
    erpCustomers: [{ id: 'c1', name: 'وليد هندي', current_balance: 3000 }],
    openingBalances: { c1: { id: 'c1', name: 'وليد هندي', phone: '', openingBalance: 0 } },
    lockedAt: '2026-12-01T00:00:00Z',
    erpLastSyncAt: '2026-12-06T00:00:00Z',
    useOpeningSnapshot: true,
  });

  // Net balance = 5000 - 2000 = 3000 (cancelled 9999 excluded!)
  assert.equal(rec.rows[0].transfersTotal, 2000);
  assert.equal(rec.rows[0].netBalance, 3000);
});

test('Order Pricing Audit verifies ERP catalog + customer discount + deposit deduction + learned rules + catches real mistakes', () => {
  const erpCache: ErpSyncCache = {
    last_sync_at: '2026-12-07T00:00:00Z',
    customers: [
      { id: 'c_r', name: 'رضا الخضري', discount_rate: 3, current_balance: 0 },
      { id: 'c_a', name: 'محمد العربي', discount_rate: 7, current_balance: 0 },
      { id: 'c_u', name: 'ام هاني', discount_rate: 0, current_balance: 0 },
    ],
    products: [
      // Deliberately mirror real ERP UUID order (3535 & Kinora & H0016 BEFORE standard شيكارة جرافيتو 16ك!)
      { id: '0001', name: 'H0016  شيكاره جرافيتو اسمنتى', unit: 'كجم', weight: '40 كجم', agent_price: 292 },
      { id: '214f', name: 'جرافيتو ابيض ناصع 16ك ( 3535 )', unit: 'شيكارة', weight: '16 كجم', agent_price: 420 },
      { id: 'a5b2', name: 'شيكاره جرافيتو كينورا', unit: 'شيكارة', weight: '16 كجم', agent_price: 208 },
      { id: 'a8f6', name: 'بستلة جرافيتو 16ك', unit: 'بستلة', weight: '16 كجم', agent_price: 300 },
      { id: '33c0', name: 'جالون عازل اسطح', unit: 'جالون', weight: '3 كجم', agent_price: 297 },
      { id: '70ed', name: 'عازل اسطح', unit: 'بستلة', weight: '10 كجم', agent_price: 990 },
      { id: 'c472', name: 'شيكارة جرافيتو الحرمين 20ك', unit: 'شيكارة', weight: '20 كجم', agent_price: 310 },
      { id: 'd061', name: 'شيكارة جرافيتو ابيض ( 1026 )', unit: 'شيكارة', weight: '16 كجم', agent_price: 380 },
      { id: 'ed1f', name: 'شيكارة جرافيتو 16ك', unit: 'شيكارة', weight: '16 كجم', agent_price: 248 },
      { id: '0867', name: 'شيكاره بايستون', unit: 'شيكارة', weight: '16 كجم', agent_price: 330 },
    ],
    in_progress_invoices: [],
    recent_invoices: [],
    collections: [],
    wallet_ledger: [],
    factory_payments: [],
    office_payments: [],
  };

  // 1. Exact match with 3% discount rounded up to nearest 5 EGP (20 * 248 * 0.97 = 4811.2 -> 4815)
  const okOrder = baseOrder({
    id: 'ORD-OK',
    customer_name: 'ا/رضا الخضري',
    raw_part1: 'عدد 20 ش كود G85\nوزن الشكارة 16ك\nا/رضا الخضري',
    collection_amount: 4815,
  });
  const okRes = auditOrderPricing({ order: okOrder, erpCache, transfers: [] });
  assert.equal(okRes.status, 'ok');
  assert.equal(okRes.shouldAlertOwner, false);

  // 2. Real mistake: wrote 20 bags in Part 1 but priced 5 bags (1205 EGP) -> MUST alert owner!
  const mistakeOrder = baseOrder({
    id: 'ORD-ERR',
    customer_name: 'ا/رضا الخضري',
    raw_part1: 'عدد 20 ش كود G85\nوزن الشكارة 16ك\nا/رضا الخضري',
    collection_amount: 1205,
  });
  const errRes = auditOrderPricing({ order: mistakeOrder, erpCache, transfers: [] });
  assert.equal(errRes.status, 'mismatch');
  assert.equal(errRes.shouldAlertOwner, true);
  assert.ok(errRes.diff < -3500);

  // 3. Deposit deducted cleanly: 480 bags * 330 * 0.93 = 147,312 - 100,000 transfer = 47,310!
  const depositOrder = baseOrder({
    id: 'ORD-DEP',
    message_ts: '2026-12-06T12:00:00+02:00',
    customer_name: 'ا/محمد العربي',
    raw_part1: 'عدد 300 ش كود 5142\nعدد 180 ش كود 5101\nوزن الشكارة 16ك\nا/محمد العربي',
    collection_amount: 47310,
  });
  const depRes = auditOrderPricing({
    order: depositOrder,
    erpCache,
    transfers: [
      baseTransfer({
        id: 'IN-TRF-0612-001',
        message_ts: '2026-12-06T10:00:00+02:00',
        customer_name: 'محمد العربي',
        amount: 100000,
      }),
    ],
  });
  assert.equal(depRes.status, 'ok_after_deposit');
  assert.equal(depRes.shouldAlertOwner, false);
  assert.equal(depRes.matchedDepositAmount, 100000);

  // 4. Owner-taught learned rule: "أم هاني خصمها 7%" suppresses false alert automatically!
  const learnedOrder = baseOrder({
    id: 'ORD-LRN',
    customer_name: 'ا/ ام هاني',
    raw_part1: 'عدد 15 ش كود G85\nوزن الشكارة 16ك\nا/ ام هاني',
    collection_amount: 3460, // 15 * 248 * 0.93 = 3459.6
  });
  const withoutRule = auditOrderPricing({ order: learnedOrder, erpCache, transfers: [], learnedRules: [] });
  assert.equal(withoutRule.shouldAlertOwner, true);

  const withRule = auditOrderPricing({
    order: learnedOrder,
    erpCache,
    transfers: [],
    learnedRules: [
      {
        id: 'PR-TEST1',
        type: 'customer_discount',
        customerName: 'ام هاني',
        discountPct: 7,
        summaryAr: 'نسبة خصم العميل (ام هاني) = 7%',
        rawOwnerReason: 'أم هاني خصمها 7%',
        createdAt: '2026-12-07T00:00:00Z',
        createdBy: 'المدير',
      },
    ],
  });
  assert.equal(withRule.status, 'ok_learned_rule');
  assert.equal(withRule.shouldAlertOwner, false);

  // 5. Regression: "6 ش كود G 24" must match شيكارة جرافيتو 16ك (248) NOT H0016 (292)!
  const g24Res = auditOrderPricing({
    order: baseOrder({
      id: 'ORD-G24',
      customer_name: 'ا/رضا الاشقر',
      raw_part1: 'عدد 6 ش كود G 24\nوزن الشكارة 16ك\nا/رضا الاشقر',
      collection_amount: 1385, // 6 * 248 * 0.93 = 1383.84 -> 1385
    }),
    erpCache: {
      ...erpCache,
      customers: [...erpCache.customers, { id: 'c_ashqar', name: 'رضا الاشقر', discount_rate: 7, current_balance: 0 }],
    },
    transfers: [],
  });
  assert.equal(g24Res.lines[0].matchedProductName, 'شيكارة جرافيتو 16ك');
  assert.equal(g24Res.status, 'ok');
  assert.equal(g24Res.shouldAlertOwner, false);

  // 6. Regression: "9 ب عازل أسطح ابيض" (10ك) must match بستلة عازل اسطح (990) NOT جالون (297)!
  const roofRes = auditOrderPricing({
    order: baseOrder({
      id: 'ORD-ROOF',
      customer_name: 'ا/احمد عبد الجليل',
      raw_part1: 'عدد 9 ب عازل أسطح ابيض\nوزن البستله 10ك\nا/احمد عبد الجليل',
      collection_amount: 8910, // 9 * 990 = 8910
    }),
    erpCache: {
      ...erpCache,
      customers: [...erpCache.customers, { id: 'c_galil', name: 'احمد عبد الجليل', discount_rate: 0, current_balance: 0 }],
    },
    transfers: [],
  });
  assert.equal(roofRes.lines[0].matchedProductName, 'عازل اسطح');
  assert.equal(roofRes.status, 'ok');
  assert.equal(roofRes.shouldAlertOwner, false);

  // 7. Regression: "100 ش كود 1026" must match 1026 (380) NOT 3535 (420)!
  const g1026Res = auditOrderPricing({
    order: baseOrder({
      id: 'ORD-1026',
      message_ts: '2026-12-07T12:35:00+02:00',
      customer_name: 'م/ سيد يحيى',
      raw_part1: 'عدد 100 ش كود 1026\nوزن الشيكاره 16ك\nم/ سيد يحيى',
      collection_amount: 26860, // 100 * 380 * 0.97 = 36860 - 10000 deposit = 26860!
    }),
    erpCache: {
      ...erpCache,
      customers: [...erpCache.customers, { id: 'c_sayed', name: 'سيد يحيي', discount_rate: 3, current_balance: 0 }],
    },
    transfers: [
      baseTransfer({
        id: 'IN-WLT-0712-003',
        message_ts: '2026-12-07T10:00:00+02:00',
        customer_name: 'م سيد يحيى',
        amount: 10000,
      }),
    ],
  });
  assert.equal(g1026Res.lines[0].matchedProductName, 'شيكارة جرافيتو ابيض ( 1026 )');
  assert.equal(g1026Res.status, 'ok_after_deposit');
  assert.equal(g1026Res.shouldAlertOwner, false);

  // 8. Cash Deposit Solutions 1, 2 & 3 on Joseph (5 * 330 = 1,650; paid 1,000 cash + 650 collection)
  assert.equal(
    isOfficeWalletTransfer({
      recipient: 'خزينة المكتب (نقدي)',
      account_type: 'خزينة_نقدي',
      method_key: 'نقدي',
      method: 'نقدي',
    }),
    false
  );
  // Solution 1: Inline cash deposit in order text
  const sol1Res = auditOrderPricing({
    order: baseOrder({
      id: 'ORD-JOS-1',
      customer_name: 'ا/ جوزيف',
      raw_part1: 'عدد 5 ش كود 5138\nوزن الشكارة 16ك\nا/ جوزيف',
      raw_part2: 'التحصيل 650\nعربون نقدي 1000',
      collection_amount: 650,
    }),
    erpCache,
    transfers: [],
  });
  assert.equal(sol1Res.status, 'ok_after_deposit');
  assert.equal(sol1Res.matchedDepositAmount, 1000);
  assert.equal(sol1Res.shouldAlertOwner, false);

  // Solution 3: Cash collection recorded in ERP collections
  const sol3Res = auditOrderPricing({
    order: baseOrder({
      id: 'ORD-JOS-3',
      message_ts: '2026-12-07T10:06:00+02:00',
      customer_name: 'ا/ جوزيف',
      raw_part1: 'عدد 5 ش كود 5138\nوزن الشكارة 16ك\nا/ جوزيف',
      raw_part2: 'التحصيل 650',
      collection_amount: 650,
    }),
    erpCache: {
      ...erpCache,
      collections: [
        { id: 'col_cash_1', date: '2026-12-07', customer_name: 'جوزيف', amount: 1000, method: 'cash' },
      ],
    },
    transfers: [],
  });
  assert.equal(sol3Res.status, 'ok_after_deposit');
  assert.equal(sol3Res.matchedDepositAmount, 1000);
  assert.equal(sol3Res.shouldAlertOwner, false);
});

test('Cancelled outflows ([ملغي]) are excluded from Audit, Office Wallet, and Factory totals without violating amount > 0', () => {
  const res = computeCrossAudit({
    fromYMD: '2026-12-01',
    toYMD: '2026-12-10',
    openingBalance: 10000,
    openingDateYMD: '2026-12-01',
    distributorGroups: [],
    orders: [],
    transfers: [],
    outflows: [
      {
        id: 'OUT-ACTIVE-1',
        created_at: '2026-12-05T10:00:00+02:00',
        message_ts: '2026-12-05T10:00:00+02:00',
        date: '05/12/2026',
        time: '10:00',
        type: 'تحويل فودافون كاش للمصنع',
        beneficiary: 'المصنع',
        amount: 3000,
        method: 'فودافون كاش',
        method_key: 'فودافون1',
        channel: 'محفظة كاش المكتب (01015013929 / 01010632760)',
        sender: 'موظف',
        whatsapp_msg_id: 'msg-out-1',
        has_receipt: true,
        notes: '',
        is_edited: false,
        edited_at: null,
        edit_history: [],
      },
      {
        id: 'OUT-CANCELLED-2',
        created_at: '2026-12-05T11:00:00+02:00',
        message_ts: '2026-12-05T11:00:00+02:00',
        date: '05/12/2026',
        time: '11:00',
        type: 'تحويل فودافون كاش للمصنع',
        beneficiary: 'المصنع',
        amount: 5000,
        method: 'فودافون كاش',
        method_key: 'فودافون1',
        channel: 'محفظة كاش المكتب (01015013929 / 01010632760)',
        sender: 'موظف',
        whatsapp_msg_id: 'msg-out-2',
        has_receipt: true,
        notes: '[ملغي] تحويل مكرر',
        is_edited: true,
        edited_at: '11:05',
        edit_history: [],
      },
    ],
    erpCache: {
      last_sync_at: '2026-12-08T12:00:00Z',
      customers: [],
      products: [],
      in_progress_invoices: [],
      recent_invoices: [],
      collections: [],
      wallet_ledger: [],
      factory_payments: [],
      office_payments: [],
      returns: [],
    },
  });

  assert.equal(res.summary.wallet.botOfficeOut, 3000);
  assert.equal(res.summary.wallet.botWalletBalance, 7000);
  assert.equal(res.summary.wallet.botFactoryTotal, 3000);
  assert.equal(res.outflowsAudit.length, 1);
  assert.equal((res.outflowsAudit[0] as { botId?: string }).botId, 'OUT-ACTIVE-1');
});

test('Phase 2: Cross-Audit enriches rows with erpRecordId, erpCreatedBy, botSender, receiptAudit evidence, and arbitrationScorecard', () => {
  const receipt: BotReceiptAudit = {
    id: 'RCP-TEST-1',
    whatsapp_msg_id: 'msg-trf-99',
    linked_record_id: 'IN-VF1-0512-001',
    linked_record_type: 'transfer',
    date: '05/12/2026',
    time: '12:00',
    sender_name: 'أحمد مندوب',
    storage_path: '2026-12/rcp1.jpg',
    mime_type: 'image/jpeg',
    reference_number: 'REF998877',
    text_data: {},
    vision: { amount: 5000, detectedChannel: 'محفظة كاش المكتب', referenceNumber: 'REF998877' },
    audit_status: 'ok',
    issues: [],
    resolved: false,
    resolved_note: '',
  };

  const res = computeCrossAudit({
    fromYMD: '2026-12-01',
    toYMD: '2026-12-10',
    openingBalance: 0,
    openingDateYMD: '2026-12-01',
    distributorGroups: [],
    orders: [
      baseOrder({
        id: 'ORD-P2-1',
        message_ts: '2026-12-05T10:00:00+02:00',
        customer_name: 'عميل تجريبي',
        sender_name: 'مندوب 1',
        collection_amount: 2000,
      }),
    ],
    transfers: [
      baseTransfer({
        id: 'IN-VF1-0512-001',
        message_ts: '2026-12-05T12:00:00+02:00',
        customer_name: 'عميل تجريبي',
        sender_name: 'أحمد مندوب',
        amount: 5000,
        whatsapp_msg_id: 'msg-trf-99',
      }),
    ],
    outflows: [],
    receiptAudits: [receipt],
    arbitrationLog: [],
    erpCache: {
      last_sync_at: '2026-12-08T12:00:00Z',
      customers: [{ id: 'cust-1', name: 'عميل تجريبي' }],
      products: [],
      in_progress_invoices: [],
      recent_invoices: [
        {
          id: 'inv-uuid-1',
          serial: 'INV-1001',
          date: '2026-12-05',
          customer_id: 'cust-1',
          customer_name: 'عميل تجريبي',
          sales_rep: 'محمود',
          created_by: 'سارة محاسبة',
          net_amount: 2200,
          delivery_status: 'delivered',
          status: 'active',
        },
      ],
      collections: [
        {
          id: 'col-uuid-1',
          date: '2026-12-05',
          customer_id: 'cust-1',
          customer_name: 'عميل تجريبي',
          amount: 4500,
          method: 'vodafone',
          employee: 'كريم حسابات',
        },
      ],
      wallet_ledger: [],
      factory_payments: [],
      office_payments: [],
      returns: [],
    },
  });

  const ordRow = res.ordersAudit[0] as Record<string, unknown>;
  assert.equal(ordRow.erpRecordId, 'inv-uuid-1');
  assert.equal(ordRow.erpCreatedBy, 'سارة محاسبة');
  assert.equal(ordRow.botSender, 'مندوب 1');

  const trfRow = res.transfersAudit[0] as Record<string, unknown>;
  assert.equal(trfRow.erpRecordId, 'col-uuid-1');
  assert.equal(trfRow.erpCreatedBy, 'كريم حسابات');
  assert.equal(trfRow.botSender, 'أحمد مندوب');
  const attachedRcp = trfRow.receiptAudit as { id?: string; referenceNumber?: string; visionAmount?: number } | null;
  assert.ok(attachedRcp);
  assert.equal(attachedRcp.id, 'RCP-TEST-1');
  assert.equal(attachedRcp.referenceNumber, 'REF998877');
  assert.equal(attachedRcp.visionAmount, 5000);

  assert.equal(res.arbitrationScorecard.totalDiscrepancies, 2);
});

test('Phase 2: computeArbitrationScorecard calculates accuracy percentages and per-staff error breakdown accurately', () => {
  const decisions: ArbitrationDecisionRecord[] = [
    {
      id: 'ARB-1',
      decidedAt: '2026-12-08T10:00:00Z',
      decidedBy: 'المدير',
      decidedBySource: 'erp',
      auditKey: 'trf:1',
      domain: 'transfer',
      discrepancyType: 'amount_mismatch',
      verdict: 'bot_wins',
      faultSource: 'erp',
      actionTaken: 'erp_corrected',
      customerName: 'عميل أ',
      botId: 'IN-1',
      erpId: 'col-1',
      botAmount: 5000,
      erpAmount: 4500,
      responsibleStaff: 'كريم حسابات',
      note: 'الإيصال 5000 والمحاسب أخطأ في الرقم',
    },
    {
      id: 'ARB-2',
      decidedAt: '2026-12-08T10:05:00Z',
      decidedBy: 'المدير',
      decidedBySource: 'erp',
      auditKey: 'trf:2',
      domain: 'transfer',
      discrepancyType: 'channel_mismatch',
      verdict: 'bot_wins',
      faultSource: 'erp',
      actionTaken: 'erp_corrected',
      customerName: 'عميل ب',
      botId: 'IN-2',
      erpId: 'col-2',
      botAmount: 3000,
      erpAmount: 3000,
      responsibleStaff: 'كريم حسابات',
      note: 'سجلها نقدي بدل فودافون1',
    },
    {
      id: 'ARB-3',
      decidedAt: '2026-12-08T10:10:00Z',
      decidedBy: 'المدير',
      decidedBySource: 'erp',
      auditKey: 'ord:1',
      domain: 'order',
      discrepancyType: 'amount_mismatch',
      verdict: 'erp_wins',
      faultSource: 'bot',
      actionTaken: 'sync_amount',
      customerName: 'عميل ج',
      botId: 'ORD-1',
      erpId: 'INV-1',
      botAmount: 2000,
      erpAmount: 2100,
      responsibleStaff: '',
      note: 'المندوب نسي إضافة شحن 100',
    },
    {
      id: 'ARB-4',
      decidedAt: '2026-12-08T10:15:00Z',
      decidedBy: 'المدير',
      decidedBySource: 'erp',
      auditKey: 'ord:2',
      domain: 'order',
      discrepancyType: 'amount_mismatch',
      verdict: 'justified_exception',
      faultSource: 'none',
      actionTaken: 'resolve_only',
      customerName: 'عميل د',
      botId: 'ORD-2',
      erpId: 'INV-2',
      botAmount: 1950,
      erpAmount: 2000,
      responsibleStaff: '',
      note: 'خصم تقريب معتمد',
    },
  ];

  const sc = computeArbitrationScorecard(decisions, {
    orders: { matched: 40, unresolvedIssues: 2 },
    transfers: { matched: 50, unresolvedIssues: 2 },
    outflows: { matched: 10, unresolvedIssues: 0 },
  });

  assert.equal(sc.totalMatched, 100);
  assert.equal(sc.totalDiscrepancies, 4);
  assert.equal(sc.totalArbitrated, 4);
  assert.equal(sc.botWinsCount, 2); // 2 ERP errors
  assert.equal(sc.erpWinsCount, 1); // 1 Bot error
  assert.equal(sc.justifiedCount, 1);
  assert.equal(sc.staffErrorBreakdown.length, 1);
  assert.equal(sc.staffErrorBreakdown[0].staffName, 'كريم حسابات');
  assert.equal(sc.staffErrorBreakdown[0].totalErrors, 2);
  assert.equal(sc.staffErrorBreakdown[0].amountMismatch, 1);
  assert.equal(sc.staffErrorBreakdown[0].channelMismatch, 1);
  assert.ok(sc.botAccuracyPct > sc.erpAccuracyPct);
});

test('Phase 4: Auto-exempts free catalogs/samples, reconciles deposits from transfers & ERP collections with ±10 EGP rounding, and honors ignoreStatusOnlyMismatch', () => {
  const res = computeCrossAudit({
    fromYMD: '2026-12-01',
    toYMD: '2026-12-10',
    openingBalance: 0,
    openingDateYMD: '2026-12-01',
    distributorGroups: [],
    orders: [
      // 1) Free catalog/sample order with 0 collection -> must be auto-exempted (matched)
      baseOrder({
        id: 'ORD-FREE-1',
        message_ts: '2026-12-09T10:00:00+02:00',
        customer_name: 'معرض النور',
        raw_part1: 'عدد 3 كتالوجات وكارتلة الوان مجانا',
        raw_part2: '',
        collection_amount: 0,
      }),
      // 2) Order with 0.25 EGP rounding diff & status mismatch
      baseOrder({
        id: 'ORD-ROUND-2',
        message_ts: '2026-12-09T11:00:00+02:00',
        customer_name: 'ياسر السويسي',
        status: 'قيد التشغيل',
        collection_amount: 5995,
      }),
      // 3) Order short by 1001 EGP (1000 EGP deposit in ERP cash collections + 1 EGP rounding!)
      baseOrder({
        id: 'ORD-DEP-3',
        message_ts: '2026-12-09T12:00:00+02:00',
        customer_name: 'شركة الدلتا',
        status: 'تم التسليم',
        collection_amount: 4994,
      }),
    ],
    transfers: [],
    outflows: [],
    smartRules: {
      amountToleranceEgp: 10,
      autoExemptFreeOrders: true,
      freeOrderKeywords: ['كتالوج', 'كتالوجات', 'كارتلة', 'عينة', 'مجانا'],
      autoMatchDeposits: true,
      depositLookbackDays: 10,
      depositLookaheadDays: 2,
      ignoreStatusOnlyMismatch: true,
      dailyDigestEnabled: true,
      dailyDigestHourCairo: 18,
      customRules: [],
    },
    erpCache: {
      last_sync_at: '2026-12-09T12:00:00Z',
      customers: [
        { id: 'c1', name: 'ياسر السويسي' },
        { id: 'c2', name: 'شركة الدلتا' },
      ],
      products: [],
      in_progress_invoices: [],
      recent_invoices: [
        {
          id: 'inv-round',
          serial: 'INV-20261209-0001',
          date: '2026-12-09',
          customer_id: 'c1',
          customer_name: 'ياسر السويسي',
          net_amount: 5994.75,
          delivery_status: 'delivered',
          status: 'active',
        },
        {
          id: 'inv-dep',
          serial: 'INV-20261209-0002',
          date: '2026-12-09',
          customer_id: 'c2',
          customer_name: 'شركة الدلتا',
          net_amount: 5995,
          delivery_status: 'delivered',
          status: 'active',
        },
      ],
      collections: [
        {
          id: 'col-dep-1',
          date: '2026-12-07',
          customer_id: 'c2',
          customer_name: 'شركة الدلتا',
          amount: 1000,
          method: 'cash',
          employee: 'خالد',
        },
      ],
      wallet_ledger: [],
      factory_payments: [],
      office_payments: [],
      returns: [],
    },
  });

  const byBotId = new Map((res.ordersAudit as Array<Record<string, unknown>>).map((r) => [String(r.botId), r]));
  assert.equal(byBotId.get('ORD-FREE-1')?.auditStatus, 'matched', 'Free catalog order must be auto-exempted as matched');
  assert.equal(byBotId.get('ORD-ROUND-2')?.auditStatus, 'matched', '0.25 EGP rounding diff + ignoreStatusOnlyMismatch must be matched');
  assert.equal(byBotId.get('ORD-DEP-3')?.auditStatus, 'matched', '-1001 EGP gap with 1000 EGP ERP cash deposit + 1 EGP rounding must be matched');
  assert.ok(String(byBotId.get('ORD-DEP-3')?.note || '').includes('عربون'), 'Deposit match note must explain the deposit source');
  assert.equal(res.summary.orders.unresolvedIssues || 0, 0, 'Zero unresolved false alarms');
});

test('Phase 5: Arabic customer matching fixes محمد/احمد prefix bug, عبد الله/عبدالله spacing, and generic 1-word collision', () => {
  const customers = [
    { id: 'c-ahmad-baqi', name: 'احمد عبد الباقى', current_balance: 0 },
    { id: 'c-moh-baqi', name: 'محمد عبد الباقي', current_balance: 0 },
    { id: 'c-khaled-single', name: 'خالد', current_balance: 0 },
    { id: 'c-khaled-abd', name: 'خالد عبدالله', current_balance: 0 },
    { id: 'c-youssef', name: 'يوسف طه', current_balance: 0 },
  ];

  // Must NEVER strip "م" from "محمد" or "ا" from "احمد"!
  assert.equal(cleanCustomerForMatch('محمد عبد الباقي'), 'محمد عبدالباقي');
  assert.equal(cleanCustomerForMatch('احمد عبد الباقى'), 'احمد عبدالباقي');
  assert.equal(findMatchingCustomer(customers, 'محمد عبد الباقي')?.id, 'c-moh-baqi');
  assert.equal(findMatchingCustomer(customers, 'احمد عبد الباقي')?.id, 'c-ahmad-baqi');

  // Must match "خالد عبد الله" to "خالد عبدالله" (NOT single generic "خالد"!)
  assert.equal(findMatchingCustomer(customers, 'خالد عبد الله')?.id, 'c-khaled-abd');

  // Single-letter title WITH slash ("ا/يوسف طه") must strip title cleanly
  assert.equal(findMatchingCustomer(customers, 'ا/يوسف طه')?.id, 'c-youssef');
});

test('Phase 5: Symmetric cash filter & internal factory/rep filter preserve real customer حسام ابو العز', () => {
  const rules = { ignoredCounterparties: ['المصنع', 'محمد ابو العز', 'محمد عادل'], customRules: [] };
  assert.equal(isIgnoredInternalCounterparty('المصنع', rules), true);
  assert.equal(isIgnoredInternalCounterparty('ا محمد ابو العز', rules), true);
  assert.equal(isIgnoredInternalCounterparty('أ/ محمد عادل', rules), true);
  assert.equal(isIgnoredInternalCounterparty('حسام ابو العز', rules), false);

  const report = computeCrossAudit({
    fromYMD: '2026-12-01',
    toYMD: '2026-12-10',
    includeCashCollections: false,
    orders: [],
    transfers: [
      baseTransfer({
        id: 'IN-CSH-0812-001',
        message_ts: '2026-12-08T10:00:00+02:00',
        customer_name: 'جوزيف سعيد',
        amount: 650,
        method: 'نقدي',
        recipient: 'خزينة المكتب (نقدي)',
        account_type: 'خزينة',
      }),
    ],
    outflows: [],
    erpCache: {
      last_sync_at: '2026-12-10T10:00:00Z',
      customers: [
        { id: 'c-factory', name: 'المصنع', current_balance: 0 },
        { id: 'c-adel', name: 'ا محمد عادل', current_balance: 0 },
        { id: 'c-hossam', name: 'حسام ابو العز', current_balance: 0 },
      ],
      products: [],
      in_progress_invoices: [],
      recent_invoices: [],
      collections: [
        { id: 'col-f', date: '2026-12-06', customer_id: 'c-factory', customer_name: 'المصنع', amount: 50000, method: 'wallet_factory' },
        { id: 'col-a', date: '2026-12-06', customer_id: 'c-adel', customer_name: 'ا محمد عادل', amount: 26970, method: 'bank_factory' },
        { id: 'col-h', date: '2026-12-07', customer_id: 'c-hossam', customer_name: 'حسام ابو العز', amount: 22000, method: 'vodafone' },
      ],
      wallet_ledger: [],
      factory_payments: [],
      office_payments: [],
      returns: [],
    },
    openingBalance: 10000,
    distributorGroups: [],
  });

  assert.equal(report.summary.transfers.excludedBotCashCount, 1);
  assert.equal(report.summary.transfers.excludedInternalCount, 2);
  assert.equal(report.transfersAudit.length, 1);
  assert.equal(report.transfersAudit[0].customerName, 'حسام ابو العز');
});

test('Phase 5: Neutral 1-click dismiss removes row from unresolvedIssues with ZERO impact on Scorecard accuracy', () => {
  const report = computeCrossAudit({
    fromYMD: '2026-12-01',
    toYMD: '2026-12-10',
    orders: [
      baseOrder({ id: 'ORD-DISMISS-1', message_ts: '2026-12-08T10:00:00+02:00', customer_name: 'عميل تجريبي', collection_amount: 500 }),
    ],
    transfers: [],
    outflows: [],
    erpCache: {
      last_sync_at: '2026-12-10T10:00:00Z',
      customers: [],
      products: [],
      in_progress_invoices: [],
      recent_invoices: [],
      collections: [],
      wallet_ledger: [],
      factory_payments: [],
      office_payments: [],
      returns: [],
    },
    openingBalance: 0,
    distributorGroups: [],
    dismissed: {
      'ord:ORD-DISMISS-1:missing_erp': {
        key: 'ord:ORD-DISMISS-1:missing_erp',
        note: '',
        dismissedAt: '2026-12-10T11:00:00Z',
        dismissedBy: 'Admin',
      },
    },
    arbitrationLog: [],
  });

  assert.equal(report.summary.orders.unresolvedIssues || 0, 0);
  assert.equal(report.summary.orders.dismissed, 1);
  assert.equal(report.ordersAudit[0].isDismissed, true);
  assert.equal(report.ordersAudit[0].isResolved, false);
  assert.equal(report.arbitrationScorecard.totalArbitrated, 0);
  assert.equal(report.arbitrationScorecard.erpWinsCount, 0);
  assert.equal(report.arbitrationScorecard.botWinsCount, 0);
  assert.equal(report.arbitrationScorecard.justifiedCount, 0);
  assert.equal(report.arbitrationScorecard.dismissedCount, 1);
});

test('Phase 5: Real Active Learning detectLearningPlan turns Arabic manager answers into executable rules', () => {
  const p1 = detectLearningPlan({
    type: 'auto',
    customerName: 'عماد صديق ↔ احمد عماد',
    note: 'عماد صديق ↔ احمد عماد\nالاثنين شخص واحد او عميل واحد',
  });
  assert.equal(p1.kind, 'alias');
  assert.equal(p1.botName, 'عماد صديق');
  assert.equal(p1.erpName, 'احمد عماد');

  const p2 = detectLearningPlan({
    type: 'auto',
    botCustomerRaw: 'وليد هندي',
    note: 'العميل ده تبع الموزع احمد عادل النمر',
  });
  assert.equal(p2.kind, 'distributor');
  assert.equal(p2.distributorName, 'احمد عادل النمر');
  assert.equal(p2.botName, 'وليد هندي');

  const p3 = detectLearningPlan({
    type: 'auto',
    note: 'دي عينات وكتالوجات مجانية للعميل',
  });
  assert.equal(p3.kind, 'free_keyword');
  assert.ok(p3.keyword);

  const p4 = detectLearningPlan({
    type: 'auto',
    erpCustomerName: 'ا محمد عادل',
    note: 'ده تحويل داخلي للمصنع مش عميل',
  });
  assert.equal(p4.kind, 'ignore_counterparty');
  assert.equal(p4.counterpartyName, 'ا محمد عادل');

  const p5 = detectLearningPlan({
    type: 'auto',
    note: 'فروق تقريب بسيطة لحد 15 جنيه عادي',
  });
  assert.equal(p5.kind, 'tolerance');
  assert.equal(p5.toleranceEgp, 15);
});



