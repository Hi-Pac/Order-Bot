import { getSupabase } from '../lib/supabase';
import {
  closeModal,
  DatePreset,
  escapeHtml,
  formatMoney,
  matchesDatePreset,
  openModal,
  showToast,
} from '../lib/utils';
import { workerDownloadExcel, workerFetch } from '../lib/workerApi';
import { OutflowRecord, TransferRecord } from '../types';
import { computeOfficeWalletLive } from './overview';

const state = {
  all: [] as TransferRecord[],
  search: '',
  methodFilter: 'الكل',
  recipientFilter: 'الكل',
  datePreset: 'all' as DatePreset,
};

export function getTransfersCache(): TransferRecord[] {
  return state.all;
}

export function setTransfersSearch(q: string): void {
  state.search = q;
  state.methodFilter = 'الكل';
  state.recipientFilter = 'الكل';
  state.datePreset = 'all';
}

export async function loadTransfersData(): Promise<TransferRecord[]> {
  const { data, error } = await getSupabase()
    .from('bot_transfers')
    .select('*')
    .order('message_ts', { ascending: false })
    .limit(1500);
  if (error) throw error;
  state.all = (data || []) as TransferRecord[];
  const badge = document.getElementById('badgeTransfersCount');
  if (badge) badge.textContent = String(state.all.length);
  return state.all;
}

function openEditTransferModal(trf: TransferRecord, onUpdated: () => Promise<void>): void {
  const body = openModal(
    `تعديل بيانات التحويل — ${trf.id}`,
    `
      <form id="editTransferForm" class="space-y-4">
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label class="block font-bold text-slate-600 mb-1">اسم العميل / الراسل</label>
            <input name="customer_name" type="text" value="${escapeHtml(trf.customer_name)}" class="w-full px-3 py-2 rounded-xl border border-slate-300" />
          </div>
          <div>
            <label class="block font-bold text-slate-600 mb-1">المبلغ (ج.م)</label>
            <input name="amount" type="number" step="0.01" min="1" value="${Number(trf.amount) || 0}" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono font-bold text-emerald-700" />
          </div>
          <div>
            <label class="block font-bold text-slate-600 mb-1">طريقة الدفع</label>
            <select name="method" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold">
              ${['فودافون كاش', 'إنستاباي', 'تحويل بنكي', 'نقدي', 'شيك']
                .map((m) => `<option value="${m}" ${trf.method === m ? 'selected' : ''}>${m}</option>`)
                .join('')}
            </select>
          </div>
          <div>
            <label class="block font-bold text-slate-600 mb-1">الحساب المستلم</label>
            <input name="recipient" type="text" value="${escapeHtml(trf.recipient)}" class="w-full px-3 py-2 rounded-xl border border-slate-300" />
          </div>
        </div>
        <div>
          <label class="block font-bold text-slate-600 mb-1">البيان / الغرض</label>
          <input name="purpose" type="text" value="${escapeHtml(trf.purpose)}" class="w-full px-3 py-2 rounded-xl border border-slate-300" />
        </div>
        <div class="bg-slate-50 p-3 rounded-2xl border border-slate-200">
          <div class="font-bold text-slate-700 mb-1">📩 نص رسالة الواتساب الأصلية:</div>
          <pre class="whitespace-pre-wrap text-[11px] text-slate-600 font-sans">${escapeHtml(trf.raw_text || '-')}</pre>
        </div>
        <div class="flex justify-end pt-2 border-t border-slate-200">
          <button type="submit" class="px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold cursor-pointer">
            <i class="fa-solid fa-floppy-disk"></i> حفظ التعديلات
          </button>
        </div>
      </form>`
  );

  body.querySelector<HTMLFormElement>('#editTransferForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target as HTMLFormElement);
    const patch = {
      customer_name: String(fd.get('customer_name') || '').trim(),
      amount: Number(fd.get('amount')) || trf.amount,
      method: String(fd.get('method') || trf.method),
      recipient: String(fd.get('recipient') || '').trim(),
      purpose: String(fd.get('purpose') || '').trim(),
      is_edited: true,
    };
    const { error } = await getSupabase().from('bot_transfers').update(patch).eq('id', trf.id);
    if (error) {
      showToast(`فشل التحديث: ${error.message}`, 'error');
      return;
    }
    showToast('تم حفظ تعديل التحويل في Supabase ✅', 'success');
    closeModal();
    await onUpdated();
  });
}

export function renderTransfersTab(
  container: HTMLElement,
  outflows: OutflowRecord[] = [],
  openingBalance = 52317.27
): void {
  const filtered = state.all.filter((t) => {
    if (!matchesDatePreset(t.message_ts, state.datePreset)) return false;
    if (state.methodFilter !== 'الكل' && !(t.method || '').includes(state.methodFilter)) return false;
    if (state.recipientFilter !== 'الكل' && !(t.recipient || '').includes(state.recipientFilter)) return false;
    if (state.search) {
      const q = state.search.toLowerCase();
      const hay = `${t.id} ${t.customer_name} ${t.recipient} ${t.purpose} ${t.method}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const totalAmount = filtered
    .filter((t) => t.status !== 'ملغي')
    .reduce((s, t) => s + (Number(t.amount) || 0), 0);
  const wallet = computeOfficeWalletLive(state.all, outflows, openingBalance);
  const instaTotal = filtered
    .filter((t) => t.status !== 'ملغي' && (t.method || '').includes('إنستا'))
    .reduce((s, t) => s + (Number(t.amount) || 0), 0);

  container.innerHTML = `
    <div class="space-y-5 animate-fade-in">
      <!-- Live Office Wallet Hero Strip -->
      <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div class="rounded-2xl p-5 text-white shadow-lg" style="background: linear-gradient(135deg, #064e3b 0%, #0f172a 100%);">
          <p class="text-xs font-bold text-emerald-300">💰 رصيد محفظة المكتب الصافي الآن</p>
          <p class="text-2xl font-black font-mono mt-1">${formatMoney(wallet.balance)}</p>
          <p class="text-[11px] text-slate-300 mt-1 font-mono">افتتاحي ${formatMoney(wallet.opening)} + وارد ${formatMoney(wallet.inTotal)} - منصرف ${formatMoney(wallet.outTotal)}</p>
        </div>
        <div class="kpi-card bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">إجمالي التحويلات المعروضة (${filtered.length})</p>
          <p class="text-2xl font-black text-indigo-700 mt-1 font-mono">${formatMoney(totalAmount)}</p>
        </div>
        <div class="kpi-card bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">إجمالي إنستاباي في الفلتر</p>
          <p class="text-2xl font-black text-violet-700 mt-1 font-mono">${formatMoney(instaTotal)}</p>
        </div>
      </div>

      <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-1.5 text-xs font-bold">
            ${['الكل', 'فودافون', 'إنستا', 'بنكي', 'نقدي']
              .map(
                (m) => `
              <button data-trf-method="${m}" class="px-3 py-1.5 rounded-xl border transition cursor-pointer ${
                  state.methodFilter === m
                    ? 'bg-indigo-600 text-white border-indigo-600'
                    : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                }">${m}</button>`
              )
              .join('')}
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <input id="transfersSearchInput" type="text" value="${escapeHtml(state.search)}"
              placeholder="بحث بالعميل أو المستلم أو البيان..."
              class="px-3 py-1.5 text-xs bg-slate-50 border border-slate-300 rounded-xl outline-none focus:border-indigo-600 w-56" />
            <button id="btnOpenImportChat" class="px-3 py-1.5 rounded-xl bg-violet-600 hover:bg-violet-700 text-white text-xs font-bold cursor-pointer">
              <i class="fa-solid fa-file-import"></i> استيراد شات
            </button>
            <button id="btnExportTransfersExcel" class="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer">
              <i class="fa-solid fa-file-excel"></i> تصدير Excel
            </button>
          </div>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-xs">
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="font-bold text-slate-500">الحساب:</span>
            ${['الكل', 'فودافون 1', 'فودافون 2', 'محفظة المكتب', 'أبو العز', 'عادل', 'المصنع']
              .map(
                (r) => `
              <button data-trf-rec="${r}" class="px-2.5 py-1 rounded-lg font-bold border cursor-pointer ${
                  state.recipientFilter === r ? 'bg-slate-800 text-white border-slate-800' : 'bg-slate-50 text-slate-600 border-slate-200'
                }">${r}</button>`
              )
              .join('')}
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            ${(
              [
                ['all', 'الكل'],
                ['today', 'اليوم'],
                ['yesterday', 'أمس'],
                ['7d', '7 أيام'],
                ['month', 'الشهر'],
              ] as const
            )
              .map(
                ([k, lbl]) => `
              <button data-trf-date="${k}" class="px-2.5 py-1 rounded-lg font-bold border cursor-pointer ${
                  state.datePreset === k ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-slate-50 text-slate-600 border-slate-200'
                }">${lbl}</button>`
              )
              .join('')}
          </div>
        </div>
      </div>

      <div id="importChatBox" class="hidden bg-white p-4 rounded-2xl border-2 border-violet-300 shadow-sm space-y-3">
        <div class="flex justify-between items-center">
          <h3 class="font-bold text-sm text-violet-900">استيراد وتفريغ رسائل تحويلات (نص شات واتساب)</h3>
          <button id="btnCloseImportChat" class="text-slate-400 hover:text-slate-700 cursor-pointer"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <textarea id="importChatTextarea" rows="5" class="w-full p-3 rounded-xl border border-slate-300 text-xs font-mono"
          placeholder="الصق هنا رسائل التحويلات المصدّرة من واتساب..."></textarea>
        <button id="btnSubmitImportChat" class="px-4 py-2 rounded-xl bg-violet-600 hover:bg-violet-700 text-white text-xs font-bold cursor-pointer">
          <i class="fa-solid fa-bolt"></i> تفريغ وحفظ في Supabase
        </button>
      </div>

      <div class="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full text-right text-xs">
            <thead class="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
              <tr>
                <th class="p-3">الكود والتاريخ</th>
                <th class="p-3">العميل / الراسل</th>
                <th class="p-3">المبلغ</th>
                <th class="p-3">طريقة الدفع</th>
                <th class="p-3">المستلم</th>
                <th class="p-3">البيان</th>
                <th class="p-3 text-center">إجراءات</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              ${
                filtered.length === 0
                  ? '<tr><td colspan="7" class="p-8 text-center text-slate-400 font-bold">لا توجد تحويلات مطابقة</td></tr>'
                  : filtered
                      .map(
                        (t) => `
                  <tr class="hover:bg-slate-50/80">
                    <td class="p-3 whitespace-nowrap">
                      <div class="font-mono font-bold text-indigo-800">${escapeHtml(t.id)}</div>
                      <div class="text-[11px] text-slate-500">${escapeHtml(t.message_date)} ${escapeHtml(t.message_time)}</div>
                      ${t.is_edited ? '<span class="px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 text-[10px] font-bold">مُعدّل</span>' : ''}
                    </td>
                    <td class="p-3 font-bold text-slate-900">${escapeHtml(t.customer_name || '-')}</td>
                    <td class="p-3 font-mono font-extrabold text-emerald-700 whitespace-nowrap">${formatMoney(t.amount)}</td>
                    <td class="p-3">${escapeHtml(t.method || '-')}</td>
                    <td class="p-3 font-semibold text-slate-700">${escapeHtml(t.recipient || '-')}</td>
                    <td class="p-3 text-slate-600 max-w-xs">${escapeHtml(t.purpose || '-')}</td>
                    <td class="p-3 text-center whitespace-nowrap space-x-1 space-x-reverse">
                      <button data-trf-edit="${escapeHtml(t.id)}" class="px-2 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-bold cursor-pointer" title="تعديل">
                        <i class="fa-solid fa-pen-to-square"></i>
                      </button>
                      <button data-trf-delete="${escapeHtml(t.id)}" class="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold cursor-pointer" title="حذف">
                        <i class="fa-solid fa-trash"></i>
                      </button>
                    </td>
                  </tr>`
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>
      </div>
    </div>`;

  container.querySelectorAll<HTMLButtonElement>('[data-trf-method]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.methodFilter = btn.dataset.trfMethod || 'الكل';
      renderTransfersTab(container, outflows, openingBalance);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-trf-rec]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.recipientFilter = btn.dataset.trfRec || 'الكل';
      renderTransfersTab(container, outflows, openingBalance);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-trf-date]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.datePreset = (btn.dataset.trfDate as DatePreset) || 'all';
      renderTransfersTab(container, outflows, openingBalance);
    });
  });

  const searchEl = container.querySelector<HTMLInputElement>('#transfersSearchInput');
  searchEl?.addEventListener('input', () => {
    state.search = searchEl.value.trim();
    renderTransfersTab(container, outflows, openingBalance);
    const nextInput = container.querySelector<HTMLInputElement>('#transfersSearchInput');
    if (nextInput) {
      nextInput.focus();
      nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length);
    }
  });

  container.querySelector('#btnOpenImportChat')?.addEventListener('click', () => {
    container.querySelector('#importChatBox')?.classList.toggle('hidden');
  });
  container.querySelector('#btnCloseImportChat')?.addEventListener('click', () => {
    container.querySelector('#importChatBox')?.classList.add('hidden');
  });
  container.querySelector('#btnSubmitImportChat')?.addEventListener('click', async () => {
    const text = container.querySelector<HTMLTextAreaElement>('#importChatTextarea')?.value.trim() || '';
    if (!text) return showToast('يرجى لصق النص أولاً', 'error');
    try {
      const res = await workerFetch<{ message: string }>('/api/transfers/import-chat', {
        method: 'POST',
        body: JSON.stringify({ text }),
      });
      showToast(res.message, 'success');
      await loadTransfersData();
      renderTransfersTab(container, outflows, openingBalance);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'فشل الاستيراد', 'error');
    }
  });

  container.querySelectorAll<HTMLButtonElement>('[data-trf-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const trf = state.all.find((t) => t.id === btn.dataset.trfEdit);
      if (trf) {
        openEditTransferModal(trf, async () => {
          await loadTransfersData();
          renderTransfersTab(container, outflows, openingBalance);
        });
      }
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-trf-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.trfDelete!;
      if (!confirm(`هل تريد حذف التحويل ${id} نهائياً؟`)) return;
      const target = state.all.find((t) => t.id === id);
      if (target?.whatsapp_msg_id) {
        await getSupabase().from('bot_deleted_msg_ids').upsert({ msg_id: target.whatsapp_msg_id }, { onConflict: 'msg_id' });
      }
      const { error } = await getSupabase().from('bot_transfers').delete().eq('id', id);
      if (error) showToast('فشل الحذف', 'error');
      else showToast('تم حذف التحويل', 'success');
      await loadTransfersData();
      renderTransfersTab(container, outflows, openingBalance);
    });
  });

  container.querySelector('#btnExportTransfersExcel')?.addEventListener('click', async () => {
    try {
      await workerDownloadExcel('/api/export-transfers-excel', 'transfers-report.xlsx', filtered.map((t) => t.id));
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'فشل التصدير', 'error');
    }
  });
}
