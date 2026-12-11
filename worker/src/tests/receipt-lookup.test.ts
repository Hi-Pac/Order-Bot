import assert from 'node:assert/strict';
import test from 'node:test';
import {
  lookupReceiptCandidatesForCollection,
  matchCollectionsBatchToReceipts,
  toIsoDate,
} from '../services/receipt-lookup';
import { BotReceiptAudit, BotTransfer, CustomerAliasEntry } from '../types/models';

const sampleTransfers: BotTransfer[] = [
  {
    id: 'TRF-1',
    message_ts: '2026-12-08T10:00:00Z',
    message_date: '08/12/2026',
    message_time: '12:00',
    status: 'confirmed',
    needs_review: false,
    sender: '201000000001@s.whatsapp.net',
    sender_name: 'أمنية',
    group_id: 'g1',
    group_name: 'جروب التحويلات',
    customer_name: 'محمد مناع',
    amount: 62000,
    method: 'تحويل بنكي',
    method_key: 'bank',
    recipient: 'المكتب',
    account_type: 'office',
    channel: 'إنستاباي',
    purpose: 'تحصيل',
    raw_text: 'تحويل 62000 من محمد مناع',
    whatsapp_msg_id: 'msg-1',
    has_media: true,
    notes: [],
    is_edited: false,
    edited_at: null,
    edit_history: [],
  },
  {
    id: 'TRF-2',
    message_ts: '2026-12-09T11:00:00Z',
    message_date: '09/12/2026',
    message_time: '13:00',
    status: 'confirmed',
    needs_review: false,
    sender: '201000000002@s.whatsapp.net',
    sender_name: 'رودينا',
    group_id: 'g1',
    group_name: 'جروب التحويلات',
    customer_name: 'أبو يوسف',
    amount: 5500,
    method: 'فودافون كاش',
    method_key: 'vodafone',
    recipient: 'محفظة المكتب',
    account_type: 'office',
    channel: 'فودافون كاش',
    purpose: 'تحصيل',
    raw_text: '5500 فودافون كاش من ابو يوسف',
    whatsapp_msg_id: 'msg-2',
    has_media: true,
    notes: [],
    is_edited: false,
    edited_at: null,
    edit_history: [],
  },
];

const sampleReceipts: BotReceiptAudit[] = [
  {
    id: 'RCP-1',
    whatsapp_msg_id: 'msg-1',
    linked_record_id: 'TRF-1',
    linked_record_type: 'transfer',
    date: '08/12/2026',
    time: '12:00',
    sender_name: 'أمنية',
    storage_path: '2026-12/rcp1.jpg',
    mime_type: 'image/jpeg',
    reference_number: 'IPN99887766',
    text_data: { customer_name: 'محمد مناع', amount: 62000 },
    vision: {
      isReceipt: true,
      amount: 62000,
      referenceNumber: 'IPN99887766',
      detectedChannel: 'إنستاباي',
      detectedMethod: 'bank',
      direction: 'incoming',
      senderAccount: 'محمد مناع',
      summary: 'تحويل إنستاباي بمبلغ 62,000 ج.م',
    },
    audit_status: 'matched',
    issues: [],
    resolved: false,
    resolved_note: '',
  },
  {
    id: 'RCP-2',
    whatsapp_msg_id: 'msg-2',
    linked_record_id: 'TRF-2',
    linked_record_type: 'transfer',
    date: '09/12/2026',
    time: '13:00',
    sender_name: 'رودينا',
    storage_path: '2026-12/rcp2.jpg',
    mime_type: 'image/jpeg',
    reference_number: 'VF12345678',
    text_data: { customer_name: 'أبو يوسف', amount: 5500 },
    vision: {
      isReceipt: true,
      amount: 5500,
      referenceNumber: 'VF12345678',
      detectedChannel: 'فودافون كاش',
      detectedMethod: 'vodafone',
      direction: 'incoming',
    },
    audit_status: 'matched',
    issues: [],
    resolved: false,
    resolved_note: '',
  },
  {
    id: 'RCP-OUTFLOW',
    whatsapp_msg_id: 'msg-3',
    linked_record_id: 'OUT-1',
    linked_record_type: 'outflow',
    date: '08/12/2026',
    time: '14:00',
    sender_name: 'أدهم',
    storage_path: '2026-12/out1.jpg',
    mime_type: 'image/jpeg',
    reference_number: 'OUT99999',
    text_data: {},
    vision: { isReceipt: true, amount: 62000, direction: 'outgoing' },
    audit_status: 'matched',
    issues: [],
    resolved: false,
    resolved_note: '',
  },
];

const sampleAliases: Record<string, CustomerAliasEntry> = {
  'ابو يوسف': {
    rawBotName: 'أبو يوسف',
    erpName: 'شركة النور للدهانات',
    erpId: 'cust-noor',
    createdAt: '2026-12-01T00:00:00Z',
  },
};

test('toIsoDate converts DD/MM/YYYY and YYYY-MM-DD cleanly', () => {
  assert.equal(toIsoDate('08/12/2026'), '2026-12-08');
  assert.equal(toIsoDate('2026-12-08T10:20:00Z'), '2026-12-08');
  assert.equal(toIsoDate(''), '');
});

test('lookupReceiptCandidatesForCollection matches exact transfer & excludes outgoing/outflow receipts', () => {
  const res = lookupReceiptCandidatesForCollection(
    {
      id: 'col-1',
      date: '2026-12-08',
      amount: 62000,
      customerName: 'محمد مناع',
      method: 'bank',
    },
    sampleReceipts,
    sampleTransfers,
    sampleAliases
  );
  assert.ok(res.bestMatch, 'Should find confident bestMatch');
  assert.equal(res.bestMatch?.auditId, 'RCP-1');
  assert.equal(res.bestMatch?.referenceNumber, 'IPN99887766');
  assert.equal(res.candidates.some((c) => c.auditId === 'RCP-OUTFLOW'), false, 'Must exclude outgoing/outflow receipts');
});

test('lookupReceiptCandidatesForCollection uses learned aliases & ±1 day tolerance', () => {
  const res = lookupReceiptCandidatesForCollection(
    {
      id: 'col-2',
      date: '2026-12-10', // recorded 1 day after WhatsApp receipt (09/12/2026)
      amount: 5500,
      customerName: 'شركة النور للدهانات',
      method: 'vodafone',
    },
    sampleReceipts,
    sampleTransfers,
    sampleAliases
  );
  assert.ok(res.bestMatch, 'Alias + ±1 day should yield confident bestMatch');
  assert.equal(res.bestMatch?.auditId, 'RCP-2');
  assert.ok(res.bestMatch!.score >= 90);
});

test('matchCollectionsBatchToReceipts returns batch map only for confident matches', () => {
  const batch = matchCollectionsBatchToReceipts(
    [
      { id: 'col-1', date: '2026-12-08', amount: 62000, customerName: 'محمد مناع', method: 'bank' },
      { id: 'col-2', date: '2026-12-09', amount: 5500, customerName: 'شركة النور للدهانات', method: 'vodafone' },
      { id: 'col-none', date: '2026-10-01', amount: 1234, customerName: 'عميل غير موجود', method: 'bank' },
    ],
    sampleReceipts,
    sampleTransfers,
    sampleAliases
  );
  assert.equal(batch['col-1']?.auditId, 'RCP-1');
  assert.equal(batch['col-2']?.auditId, 'RCP-2');
  assert.equal(batch['col-none'], undefined);
});
