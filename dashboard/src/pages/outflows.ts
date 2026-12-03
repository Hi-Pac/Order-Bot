import { getSupabase } from '../lib/supabase';
import { escapeHtml, formatMoney, showToast } from '../lib/utils';
import { CashOfficeRecord, OutflowRecord } from '../types';

const state = {
  outflows: [] as OutflowRecord[],
  cashOffice: [] as CashOfficeRecord[],
};

export async function loadOutflowsData(): Promise<void> {
  const sb = getSupabase();
  const [outRes, cashRes] = await Promise.all([
    sb.from('bot_outflows').select('*').order('message_ts', { ascending: false }).limit(1000),
    sb.from('bot_cash_office').select('*').order('message_ts', { ascending: false }).limit(500),
  ]);
  if (outRes.error) throw outRes.error;
  state.outflows = (outRes.data || []) as OutflowRecord[];
  state.cashOffice = (cashRes.data || []) as CashOfficeRecord[];

  const badge = document.getElementById('badgeOutflowsCount');
  if (badge) badge.textContent = String(state.outflows.length);
}

/**
 * 100% Supabase-backed Single Source of Truth (ZERO localStorage overrides!)
 */
export function renderOutflowsTab(container: HTMLElement): void {
  const totalOutflows = state.outflows.reduce((s, o) => s + (Number(o.amount) || 0), 0);
  const factoryTotal = state.outflows
    .filter((o) => (o.type || '').includes('مصنع') || (o.beneficiary || '').includes('مصنع'))
    .reduce((s, o) => s + (Number(o.amount) || 0), 0);
  const tipsTotal = state.outflows
    .filter((o) => /إكرامية|اكرامية|سائق/.test(o.type || ''))
    .reduce((s, o) => s + (Number(o.amount) || 0), 0);
  const cashOfficeTotal = state.cashOffice.reduce((s, c) => s + (Number(c.amount) || 0), 0);

  container.innerHTML = `
    <div class="space-y-5">
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">إجمالي المنصرف (${state.outflows.length})</p>
          <p class="text-2xl font-extrabold text-rose-700 mt-1 font-mono">${formatMoney(totalOutflows)}</p>
        </div>
        <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">تحويلات المصنع</p>
          <p class="text-2xl font-extrabold text-slate-900 mt-1 font-mono">${formatMoney(factoryTotal)}</p>
        </div>
        <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">إكراميات السائقين والمناديب</p>
          <p class="text-2xl font-extrabold text-amber-600 mt-1 font-mono">${formatMoney(tipsTotal)}</p>
        </div>
        <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">خزينة المكتب (نقدي المكتب)</p>
          <p class="text-2xl font-extrabold text-emerald-700 mt-1 font-mono">${formatMoney(cashOfficeTotal)}</p>
        </div>
      </div>

      <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm space-y-3">
        <h3 class="font-bold text-sm text-slate-800">إضافة منصرف يدوي (يُحفظ مباشرة في Supabase)</h3>
        <form id="addOutflowForm" class="grid grid-cols-1 sm:grid-cols-5 gap-2">
          <select id="newOutType" class="px-3 py-2 rounded-xl border border-slate-300 text-xs font-bold bg-slate-50">
            <option value="تحويل فودافون كاش للمصنع">تحويل فودافون كاش للمصنع</option>
            <option value="إكرامية سائق / مندوب">إكرامية سائق / مندوب</option>
            <option value="سحب كاش لخزينة المكتب (نقدي المكتب)">سحب كاش لخزينة المكتب</option>
            <option value="مصروفات فرع أخرى">مصروفات فرع أخرى</option>
          </select>
          <input id="newOutBen" type="text" placeholder="المستفيد (مثلاً المصنع)" class="px-3 py-2 rounded-xl border border-slate-300 text-xs" required />
          <input id="newOutAmt" type="number" step="0.01" min="1" placeholder="المبلغ" class="px-3 py-2 rounded-xl border border-slate-300 text-xs font-mono" required />
          <input id="newOutNotes" type="text" placeholder="ملاحظات / بيان" class="px-3 py-2 rounded-xl border border-slate-300 text-xs" />
          <button type="submit" class="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer">
            <i class="fa-solid fa-plus"></i> تسجيل منصرف
          </button>
        </form>
      </div>

      <div class="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full text-right text-xs">
            <thead class="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
              <tr>
                <th class="p-3">الكود والتاريخ</th>
                <th class="p-3">النوع</th>
                <th class="p-3">المستفيد</th>
                <th class="p-3">القناة / الحساب</th>
                <th class="p-3">المبلغ (تعديل مباشر)</th>
                <th class="p-3">البيان</th>
                <th class="p-3 text-center">حذف</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              ${state.outflows
                .map(
                  (o) => `
                <tr class="hover:bg-slate-50/80">
                  <td class="p-3 whitespace-nowrap">
                    <div class="font-mono font-bold text-rose-700">${escapeHtml(o.id)}</div>
                    <div class="text-[11px] text-slate-500">${escapeHtml(o.date)} ${escapeHtml(o.time)}</div>
                  </td>
                  <td class="p-3 font-semibold">${escapeHtml(o.type)}</td>
                  <td class="p-3 font-bold">${escapeHtml(o.beneficiary)}</td>
                  <td class="p-3">
                    <select data-out-channel="${escapeHtml(o.id)}" class="px-2 py-1 rounded-lg border border-slate-300 text-xs bg-white">
                      ${[
                        'محفظة كاش المكتب (01015013929 / 01010632760)',
                        'أ/ محمد أبو العز',
                        'أ/ محمد عادل',
                        'نقدي المكتب',
                      ]
                        .map((ch) => `<option value="${ch}" ${o.channel === ch ? 'selected' : ''}>${ch}</option>`)
                        .join('')}
                    </select>
                  </td>
                  <td class="p-3">
                    <input data-out-amount="${escapeHtml(o.id)}" type="number" step="0.01" value="${Number(o.amount) || 0}"
                      class="w-28 px-2 py-1 rounded-lg border border-slate-300 font-mono font-bold text-rose-700" />
                  </td>
                  <td class="p-3 text-slate-600 max-w-xs">${escapeHtml(o.notes || '-')}</td>
                  <td class="p-3 text-center">
                    <button data-out-delete="${escapeHtml(o.id)}" class="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold cursor-pointer">
                      <i class="fa-solid fa-trash"></i>
                    </button>
                  </td>
                </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>`;

  container.querySelector<HTMLFormElement>('#addOutflowForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const type = container.querySelector<HTMLSelectElement>('#newOutType')!.value;
    const beneficiary = container.querySelector<HTMLInputElement>('#newOutBen')!.value.trim();
    const amount = parseFloat(container.querySelector<HTMLInputElement>('#newOutAmt')!.value) || 0;
    const notes = container.querySelector<HTMLInputElement>('#newOutNotes')!.value.trim();
    if (amount <= 0) return;

    const now = new Date();
    const id = `OUT-MAN-${now.getTime().toString().slice(-6)}`;
    const date = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo' }).format(now);
    const time = now.toLocaleTimeString('en-US', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', hour12: true });

    const { error } = await getSupabase().from('bot_outflows').insert({
      id,
      message_ts: now.toISOString(),
      date,
      time,
      type,
      beneficiary,
      amount,
      channel: 'محفظة كاش المكتب (01015013929 / 01010632760)',
      sender: 'إدخال يدوي',
      notes,
    });
    if (error) showToast(`فشل التسجيل: ${error.message}`, 'error');
    else {
      showToast('تم تسجيل المنصرف في Supabase بنجاح', 'success');
      await loadOutflowsData();
      renderOutflowsTab(container);
    }
  });

  container.querySelectorAll<HTMLSelectElement>('[data-out-channel]').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const id = sel.dataset.outChannel!;
      const channel = sel.value;
      const type = channel.includes('أبو العز')
        ? 'تحويل للمصنع من أ/ محمد أبو العز'
        : channel.includes('عادل')
          ? 'تحويل للمصنع من أ/ محمد عادل'
          : channel.includes('نقدي')
            ? 'سحب كاش لخزينة المكتب (نقدي المكتب)'
            : 'تحويل فودافون كاش للمصنع';
      const { error } = await getSupabase().from('bot_outflows').update({ channel, type }).eq('id', id);
      if (error) showToast('فشل تحديث القناة', 'error');
      else showToast('تم حفظ القناة في قاعدة البيانات', 'success');
      await loadOutflowsData();
      renderOutflowsTab(container);
    });
  });

  container.querySelectorAll<HTMLInputElement>('[data-out-amount]').forEach((inp) => {
    inp.addEventListener('change', async () => {
      const id = inp.dataset.outAmount!;
      const amount = parseFloat(inp.value) || 0;
      if (amount <= 0) return;
      const { error } = await getSupabase().from('bot_outflows').update({ amount, is_edited: true }).eq('id', id);
      if (error) showToast('فشل تحديث المبلغ', 'error');
      else showToast('تم تحديث المبلغ في Supabase', 'success');
      await loadOutflowsData();
      renderOutflowsTab(container);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-out-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.outDelete!;
      if (!confirm(`هل تريد حذف السجل ${id} نهائياً؟`)) return;
      const { error } = await getSupabase().from('bot_outflows').delete().eq('id', id);
      if (error) showToast('فشل الحذف', 'error');
      else showToast('تم الحذف بنجاح', 'success');
      await loadOutflowsData();
      renderOutflowsTab(container);
    });
  });
}
