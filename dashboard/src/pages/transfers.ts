import { getSupabase } from '../lib/supabase';
import { escapeHtml, formatMoney, showToast } from '../lib/utils';
import { workerDownloadExcel, workerFetch } from '../lib/workerApi';
import { TransferRecord } from '../types';

const state = {
  all: [] as TransferRecord[],
  search: '',
  methodFilter: 'الكل',
};

export async function loadTransfersData(): Promise<TransferRecord[]> {
  const { data, error } = await getSupabase()
    .from('bot_transfers')
    .select('*')
    .order('message_ts', { ascending: false })
    .limit(1000);
  if (error) throw error;
  state.all = (data || []) as TransferRecord[];
  const badge = document.getElementById('badgeTransfersCount');
  if (badge) badge.textContent = String(state.all.length);
  return state.all;
}

export function renderTransfersTab(container: HTMLElement): void {
  const filtered = state.all.filter((t) => {
    if (state.methodFilter !== 'الكل' && !(t.method || '').includes(state.methodFilter)) return false;
    if (state.search) {
      const q = state.search.toLowerCase();
      const hay = `${t.id} ${t.customer_name} ${t.recipient} ${t.purpose} ${t.method}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const totalAmount = filtered.reduce((s, t) => s + (Number(t.amount) || 0), 0);
  const officeWalletIn = state.all
    .filter((t) => /محفظة المكتب|فودافون 1|فودافون 2|فودافون كاش/.test(t.recipient || ''))
    .reduce((s, t) => s + (Number(t.amount) || 0), 0);
  const instaTotal = state.all
    .filter((t) => (t.method || '').includes('إنستا'))
    .reduce((s, t) => s + (Number(t.amount) || 0), 0);

  container.innerHTML = `
    <div class="space-y-5">
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">إجمالي التحويلات المعروضة (${filtered.length})</p>
          <p class="text-2xl font-extrabold text-indigo-700 mt-1 font-mono">${formatMoney(totalAmount)}</p>
        </div>
        <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">وارد محفظة المكتب (فودافون 1 + 2)</p>
          <p class="text-2xl font-extrabold text-emerald-700 mt-1 font-mono">${formatMoney(officeWalletIn)}</p>
        </div>
        <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">إجمالي إنستاباي</p>
          <p class="text-2xl font-extrabold text-violet-700 mt-1 font-mono">${formatMoney(instaTotal)}</p>
        </div>
      </div>

      <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm flex flex-wrap items-center justify-between gap-3">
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
            placeholder="بحث باسم العميل أو المستلم أو البيان..."
            class="px-3 py-1.5 text-xs bg-slate-50 border border-slate-300 rounded-xl outline-none focus:border-indigo-600 w-60" />
          <button id="btnOpenImportChat" class="px-3 py-1.5 rounded-xl bg-violet-600 hover:bg-violet-700 text-white text-xs font-bold cursor-pointer">
            <i class="fa-solid fa-file-import"></i> استيراد شات
          </button>
          <button id="btnExportTransfersExcel" class="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer">
            <i class="fa-solid fa-file-excel"></i> تصدير Excel
          </button>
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
                    <td class="p-3 text-center">
                      <button data-trf-delete="${escapeHtml(t.id)}" class="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold cursor-pointer">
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
      renderTransfersTab(container);
    });
  });

  const searchEl = container.querySelector<HTMLInputElement>('#transfersSearchInput');
  searchEl?.addEventListener('input', () => {
    state.search = searchEl.value.trim();
    renderTransfersTab(container);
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
      renderTransfersTab(container);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'فشل الاستيراد', 'error');
    }
  });

  container.querySelectorAll<HTMLButtonElement>('[data-trf-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.trfDelete!;
      if (!confirm(`هل تريد حذف التحويل ${id} نهائياً؟`)) return;
      const { error } = await getSupabase().from('bot_transfers').delete().eq('id', id);
      if (error) showToast('فشل الحذف', 'error');
      else showToast('تم حذف التحويل', 'success');
      await loadTransfersData();
      renderTransfersTab(container);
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
