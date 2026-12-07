import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractCashDepositFromText,
  isOrderPart1,
  isOrderPart2,
  parseOrder,
  parseQuickOrderCommand,
} from '../parsers/order-parser';
import {
  isChatterMessage,
  parseExportedChat,
  parseFactoryOutflow,
  parseQuickTransferCommand,
  parseUnifiedTransfer,
} from '../parsers/transfer-parser';

test('Order parser handles full two-part construction order accurately', () => {
  const part1 = `- عدد 75 ش كود G36
وزن الشكارة 16ك
حصوة الكتالوج
ت بتاريخ/9/11/2026
العنوان/ سبرباي - بجوار موقف سبرباي الجديد
ا/ احمد سمير مبروك
⬅️ برجاء ارسال عدد 1 بروه هديه للصنايعيه`;

  const part2 = `- التحصيل ١٧٦٧٠
01098085504`;

  assert.equal(isOrderPart1(part1), true);
  assert.equal(isOrderPart2(part2), true);

  const parsed = parseOrder(part1, part2);
  assert.equal(parsed.customerName, 'ا/ احمد سمير مبروك');
  assert.equal(parsed.collectionAmount, 17670);
  assert.equal(parsed.phone, '01098085504');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].quantity, 75);
  assert.equal(parsed.gifts.length, 1);
  assert.equal(parsed.isComplete, true);
});

test('isOrderPart2 detects Eastern Arabic digits without phone number', () => {
  assert.equal(isOrderPart2('التحصيل ١٦٨٥'), true);
  assert.equal(isOrderPart2('تحصيل ٢٥٠٠'), true);
  assert.equal(isOrderPart2('شكراً يا هندسة'), false);
});

test('Quick order commands support Arabic-Indic digits, arrows, multi-field edits, and cancellations', () => {
  assert.deepEqual(parseQuickOrderCommand('تعديل التحصيل ٤٥٠٠'), { type: 'amount', value: 4500 });
  assert.deepEqual(parseQuickOrderCommand('تعديل الهاتف ٠١٠١٢٣٤٥٦٧٨'), { type: 'phone', value: '01012345678' });
  assert.deepEqual(parseQuickOrderCommand('⬅️تعديل\nالتحصيل 310\n01006220946'), {
    type: 'multi',
    amount: 310,
    phone: '01006220946',
  });
  assert.deepEqual(parseQuickOrderCommand('إلغاء الطلب'), { type: 'cancel' });
  assert.deepEqual(parseQuickOrderCommand('لاغي'), { type: 'cancel' });
  assert.deepEqual(parseQuickOrderCommand('تعديل العنوان طنطا شارع البحر'), {
    type: 'address',
    value: 'طنطا شارع البحر',
  });
  assert.deepEqual(parseQuickOrderCommand('تعديل العميل م/ سامي عبدالله'), {
    type: 'customer',
    value: 'م/ سامي عبدالله',
  });
  const itemsEdit = parseQuickOrderCommand('تعديل\nعدد 10 ش كود G85\nوزن الشكارة 16 ك');
  assert.equal(itemsEdit?.type, 'items');
  if (itemsEdit?.type === 'items') {
    assert.ok(itemsEdit.rawPart1.includes('عدد 10 ش كود G85'));
  }
});

test('Quick transfer commands parse amount, channel, customer, and cancel replies accurately', () => {
  assert.deepEqual(parseQuickTransferCommand('تعديل\n540'), { type: 'edit', amount: 540 });
  assert.deepEqual(parseQuickTransferCommand('تعديل المبلغ ٥٤٠'), { type: 'edit', amount: 540 });
  const chEdit = parseQuickTransferCommand('تعديل الحساب فودافون 2');
  assert.equal(chEdit?.type, 'edit');
  if (chEdit?.type === 'edit') {
    assert.equal(chEdit.recipient, 'فودافون 2');
    assert.equal(chEdit.methodKey, 'فودافون2');
  }
  assert.deepEqual(parseQuickTransferCommand('إلغاء التحويل'), { type: 'cancel' });
  assert.equal(parseQuickTransferCommand('وارد\nعميل\nفودافون 1\n500\nالمكتب\nتحصيل'), null);
});

test('Unified strict transfer parser handles labeled and bare formats + smart routing', () => {
  const inflowMsg = `نوع الحركة / وارد
الراسل / عادل فتوح
طريقة الدفع / فودافون1
المبلغ / ٥٢٠٠
المرسل إليه / المكتب
البيان / تحصيل طلبية اليوم`;

  const res = parseUnifiedTransfer(inflowMsg);
  assert.equal(res.isValid, true);
  assert.equal(res.isOutflow, false);
  assert.equal(res.customerName, 'عادل فتوح');
  assert.equal(res.amount, 5200);
  assert.equal(res.recipient, 'فودافون 1'); // Must NOT confuse customer "عادل فتوح" with rep "محمد عادل"

  const outflowMsg = `صادر
محفظة المكتب
انستاباي
25000
المصنع
دفعة للمصنع`;

  const outRes = parseUnifiedTransfer(outflowMsg);
  assert.equal(outRes.isValid, true);
  assert.equal(outRes.isOutflow, true);
  assert.equal(outRes.amount, 25000);
  assert.equal(outRes.method, 'إنستاباي');

  const invalidMsg = `وارد
أحمد
غير معروف
1000`;
  const badRes = parseUnifiedTransfer(invalidMsg);
  assert.equal(badRes.isValid, false);
  assert.ok(badRes.errors.length >= 1);
});

test('Factory outflow parser ignores return permits, summary totals, and tiny numbers', () => {
  assert.equal(parseFactoryOutflow('إذن مرتجع 5000', 'u1', 'موظف'), null);
  assert.equal(parseFactoryOutflow('اجمالى التحويل /85000 جنيه\nالمصنع', 'u1', 'موظف'), null);
  assert.equal(parseFactoryOutflow('إجمالي التحويلات 120000 للمصنع', 'u1', 'موظف'), null);
  assert.equal(parseFactoryOutflow('12 شيكارة', 'u1', 'موظف'), null);
  const valid = parseFactoryOutflow('تحويل ١٥٠٠٠ للمصنع', 'u1', 'Mohamed Aboelezz');
  assert.ok(valid);
  assert.equal(valid.amount, 15000);
  assert.equal(valid.channel, 'أ/ محمد أبو العز');
});

test('Unified transfer parser tolerates Vodafone typos and rejects summary messages', () => {
  const typoMsg = `وارد
محمد عبدالله
3500
فوادافون 1
المكتب
تحصيل طلبية استلمت اليوم`;
  const parsed = parseUnifiedTransfer(typoMsg);
  assert.equal(parsed.isValid, true);
  assert.equal(parsed.isOutflow, false);
  assert.equal(parsed.amount, 3500);
  assert.equal(parsed.methodKey, 'فودافون1');
  assert.equal(parsed.recipient, 'فودافون 1');
  assert.equal(parsed.accountType, 'محفظة_المكتب_1');

  const summaryMsg = `اجمالى التحويل /85000 جنيه
المصنع`;
  const sumRes = parseUnifiedTransfer(summaryMsg);
  assert.equal(sumRes.isValid, false);

  // Complete 5-line factory outflow without optional 6th statement line must still be accepted!
  const factoryNoNote = `صادر
المكتب
فودافون 1
50000
المصنع`;
  const facRes = parseUnifiedTransfer(factoryNoNote);
  assert.equal(facRes.isValid, true);
  assert.equal(facRes.isOutflow, true);
  assert.equal(facRes.amount, 50000);
  assert.equal(facRes.beneficiary, 'المصنع');
  assert.equal(facRes.methodKey, 'فودافون1');
  assert.equal(facRes.statement, 'دفعة للمصنع');
});

test('Exported WhatsApp chat parser extracts multi-line messages', () => {
  const dump = `[22/11/2026, 10:15:00 AM] Ahmed: وارد
م/ حسن
فودافون2
3000
المكتب
عربون`;
  const msgs = parseExportedChat(dump);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].dateStr, '22/11/2026');
  assert.equal(msgs[0].sender, 'Ahmed');
  assert.ok(msgs[0].body.includes('3000'));
});

test('Order-agnostic smart transfer parser handles shuffled lines, missing statement on inflows, and chatter filter', () => {
  // Shuffled lines: statement & recipient before method, inline amount with currency
  const shuffledInflow = `تحصيل طلبية النهارده
المكتب
فودافون 1
5200 جنيه
وارد
ا/ طارق المنشاوي`;
  const sRes = parseUnifiedTransfer(shuffledInflow);
  assert.equal(sRes.isValid, true);
  assert.equal(sRes.isOutflow, false);
  assert.equal(sRes.amount, 5200);
  assert.equal(sRes.methodKey, 'فودافون1');
  assert.equal(sRes.recipient, 'فودافون 1');
  assert.equal(sRes.customerName, 'ا/ طارق المنشاوي');
  assert.equal(sRes.statement, 'تحصيل طلبية النهارده');

  // Incoming transfer WITHOUT optional statement auto-defaults to 'تحصيل / دفعة'
  const inflowNoNote = `وارد
م/ خالد عيسى
فودافون 2
3400
المكتب`;
  const noNoteRes = parseUnifiedTransfer(inflowNoNote);
  assert.equal(noNoteRes.isValid, true);
  assert.equal(noNoteRes.isOutflow, false);
  assert.equal(noNoteRes.amount, 3400);
  assert.equal(noNoteRes.methodKey, 'فودافون2');
  assert.equal(noNoteRes.statement, 'تحصيل / دفعة');

  // Chatter filter suppresses short non-financial greetings/acks but never real transfers
  assert.equal(isChatterMessage('تمام'), true);
  assert.equal(isChatterMessage('شكراً 👍'), true);
  assert.equal(isChatterMessage('حاضر يا أستاذ'), true);
  assert.equal(isChatterMessage('وارد\n5000'), false);
  assert.equal(isChatterMessage('فودافون 1 3500'), false);

  // Customer "حسام ابو العز" must NOT be confused with rep "أ/ محمد أبو العز", nor put "المكتب" in customerName!
  const hossamRes = parseUnifiedTransfer(
    `وارد\nحسام ابو العز\nفودافون 2\n22000 ج\nالمكتب\nتحصيل طلبيه استلمت اليوم`
  );
  assert.equal(hossamRes.isValid, true);
  assert.equal(hossamRes.customerName, 'حسام ابو العز');
  assert.equal(hossamRes.recipient, 'فودافون 2');
  assert.equal(hossamRes.accountType, 'محفظة_المكتب_2');

  // Outflow with "محفظه" or omitted factory must put "المصنع" as beneficiary
  const outNoFactory = parseUnifiedTransfer(`صادر\nمحمد عادل\nانستاباي\n70000\nدفعة حساب`);
  assert.equal(outNoFactory.isValid, true);
  assert.equal(outNoFactory.isOutflow, true);
  assert.equal(outNoFactory.beneficiary, 'المصنع');

  // Military/honorific title "اللواء/ السيد العشري" must be parsed cleanly (NOT "خلطه عاديه"!)
  const p1General = parseOrder(
    `عدد 25 ش كود G-28\nوزن الشكارة 20ك\nخلطه عاديه\nالعنوان/ الجيزه\nمدرسة التحرير الابتدائيه\nاللواء/ السيد العشري`,
    `التحصيل 27550ج\n01006045110`
  );
  assert.equal(p1General.customerName, 'اللواء/ السيد العشري');

  // Cash transfer (Solution #2) MUST route to 'خزينة المكتب (نقدي)' / 'خزينة_نقدي', NEVER Office Vodafone Wallet!
  const cashTrf = parseUnifiedTransfer(
    `وارد\nأ/ جوزيف\nنقدي\n1000\nالمكتب\nعربون نقدي بالمكتب`
  );
  assert.equal(cashTrf.isValid, true);
  assert.equal(cashTrf.amount, 1000);
  assert.equal(cashTrf.methodKey, 'نقدي');
  assert.equal(cashTrf.recipient, 'خزينة المكتب (نقدي)');
  assert.equal(cashTrf.accountType, 'خزينة_نقدي');

  // Inline cash deposit (Solution #1) extracts deposit cleanly without confusing remaining collection or phone
  assert.equal(extractCashDepositFromText('التحصيل 650\nعربون نقدي 1000\n01001234567'), 1000);
  assert.equal(extractCashDepositFromText('مدفوع 1000 كاش بالمكتب - الباقي 650'), 1000);
  const parsedSplit = parseOrder('عدد 5 ش كود 5138\nا/ جوزيف', 'مدفوع 1000 كاش - الباقي 650\n01001234567');
  assert.equal(parsedSplit.collectionAmount, 650);
});
