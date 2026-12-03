const { parseOrder, isOrderPart1, isOrderPart2 } = require('./parser');

const msg1 = `- عدد 75 ش كود G36
وزن الشكارة 16ك 
حصوة الكتالوج 
ت بتاريخ/9/11/2026
العنوان/ سبرباي - بجوار موقف سبرباي الجديد
ا/ احمد سمير مبروك 
برجاء الاتصال علي الفرع لمعرفه التحصيل 
⬅️ برجاء ارسال عدد 1 بروه هديه للصنايعيه 
⬅️ برجاء ارسال عدد 1 طقم كتالوج جرانيت و1طقم كتالوج جرافيتو`;

const msg2 = `- التحصيل 17670
  01098085504`;

console.log('isOrderPart1:', isOrderPart1(msg1));
console.log('isOrderPart2:', isOrderPart2(msg2));

const parsed = parseOrder(msg1, msg2);
console.log('\n--- PARSED ORDER RESULT ---');
console.log(JSON.stringify(parsed, null, 2));
