import { getSupabase } from '../lib/supabase';
import { escapeHtml, formatMoney, showToast } from '../lib/utils';
import { workerDownloadExcel, workerFetch } from '../lib/workerApi';
import { OrderRecord } from '../types';

export interface OrdersState {
  all: OrderRecord[];
  statusFilter: string;
  search: string;
}

const state: OrdersState = {
  all: [],
  statusFilter: 'الكل',
  search: '',
};

export async function loadOrdersData(): Promise<OrderRecord[]> {
  const { data, error } = await getSupabase()
    .from('bot_orders')
    .select('*')
    .order('message_ts', { ascending: false })
    .limit(1000);
  if (error) throw error;
  state.all = (data || []) as OrderRecord[];
  const badge = document.getElementById('badgeOrdersCount');
  if (badge) badge.textContent = String(state.all.length);
  return state.all;
}

export function renderOrdersTab(container: HTMLElement): void {
  const filtered = state.all.filter((o) => {
    if (state.statusFilter === 'يحتاج مراجعة' && !o.needs_review) return false;
    else if (state.statusFilter !== 'الكل' && state.statusFilter !== 'يحتاج مراجعة' && o.status !== state.statusFilter) return false;
    if (state.search) {
      const q = state.search.toLowerCase();
      const hay = `${o.id} ${o.customer_name} ${o.phone} ${o.address} ${(o.items || []).map((i) => i.raw).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const totalCollection = filtered
    .filter((o) => o.status !== 'ملغي')
    .reduce((s, o) => s + (Number(o.collection_amount) || 0), 0);
  const inProgress = filtered.filter((o) => o.status === 'قيد التشغيل').length;
  const reviewCount = state.all.filter((o) => o.needs_review).length;

  container.innerHTML = `
    <div class="space-y-5">
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">إجمالي الطلبيات المعروضة</p>
          <p class="text-2xl font-extrabold text-slate-900 mt-1 font-mono">${filtered.length}</p>
        </div>
        <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">إجمالي المطلوب تحصيله</p>
          <p class="text-2xl font-extrabold text-emerald-700 mt-1 font-mono">${formatMoney(totalCollection)}</p>
        </div>
        <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">قيد التشغيل</p>
          <p class="text-2xl font-extrabold text-amber-600 mt-1 font-mono">${inProgress}</p>
        </div>
        <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">طلبيات AI تحتاج مراجعة</p>
          <p class="text-2xl font-extrabold ${reviewCount > 0 ? 'text-rose-600' : 'text-slate-400'} mt-1 font-mono">${reviewCount}</p>
        </div>
      </div>

      <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-1.5 text-xs font-bold">
          ${['الكل', 'قيد التشغيل', 'تم التسليم', 'ملغي', 'يحتاج مراجعة']
            .map(
              (st) => `
            <button data-order-filter="${st}" class="px-3 py-1.5 rounded-xl border transition cursor-pointer ${
                state.statusFilter === st
                  ? 'bg-emerald-700 text-white border-emerald-700'
                  : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
              }">${st}${st === 'يحتاج مراجعة' && reviewCount > 0 ? ` (${reviewCount})` : ''}</button>`
            )
            .join('')}
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <input id="ordersSearchInput" type="text" value="${escapeHtml(state.search)}"
            placeholder="بحث بالعميل أو الهاتف أو الصنف..."
            class="px-3 py-1.5 text-xs bg-slate-50 border border-slate-300 rounded-xl outline-none focus:border-emerald-600 w-60" />
          <button id="btnSyncOrdersHistory" class="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold cursor-pointer">
            <i class="fa-solid fa-rotate"></i> مزامنة صامتة
          </button>
          <button id="btnExportOrdersExcel" class="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer">
            <i class="fa-solid fa-file-excel"></i> تصدير Excel
          </button>
        </div>
      </div>

      <div class="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full text-right text-xs">
            <thead class="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
              <tr>
                <th class="p-3">الكود والتاريخ</th>
                <th class="p-3">العميل / الهاتف</th>
                <th class="p-3">العنوان</th>
                <th class="p-3">الأصناف والمواصفات</th>
                <th class="p-3">التحصيل</th>
                <th class="p-3">الحالة</th>
                <th class="p-3 text-center">إجراءات</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              ${
                filtered.length === 0
                  ? '<tr><td colspan="7" class="p-8 text-center text-slate-400 font-bold">لا توجد طلبيات مطابقة</td></tr>'
                  : filtered
                      .map(
                        (o) => `
                  <tr class="hover:bg-slate-50/80 ${o.needs_review ? 'bg-amber-50/40' : ''}">
                    <td class="p-3 whitespace-nowrap">
                      <div class="font-mono font-bold text-slate-900">${escapeHtml(o.id)}</div>
                      <div class="text-[11px] text-slate-500">${escapeHtml(o.message_date)} ${escapeHtml(o.message_time)}</div>
                      <div class="flex gap-1 mt-1">
                        ${o.is_edited ? '<span class="px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 text-[10px] font-bold">مُعدّل</span>' : ''}
                        ${o.ai_parsed ? `<span class="px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 text-[10px] font-bold">AI ${Math.round((o.ai_confidence || 0) * 100)}%</span>` : ''}
                        ${o.needs_review ? '<span class="px-1.5 py-0.5 rounded bg-amber-200 text-amber-900 text-[10px] font-bold">⚠️ مراجعة</span>' : ''}
                      </div>
                    </td>
                    <td class="p-3">
                      <div class="font-bold text-slate-900">${escapeHtml(o.customer_name || '-')}</div>
                      <div class="font-mono text-slate-500">${escapeHtml(o.phone || '-')}</div>
                    </td>
                    <td class="p-3 max-w-[180px] text-slate-700">${escapeHtml(o.address || '-')}</td>
                    <td class="p-3 max-w-xs">
                      <div class="space-y-0.5">
                        ${(o.items || []).map((i) => `<div>• ${escapeHtml(i.raw || `${i.quantity} ${i.description}`)}</div>`).join('') || '<span class="text-slate-400">-</span>'}
                      </div>
                      ${o.weight ? `<div class="text-[10px] text-slate-500 mt-0.5">وزن: ${escapeHtml(o.weight)} ${o.texture ? `| ${escapeHtml(o.texture)}` : ''}</div>` : ''}
                      ${(o.gifts || []).length ? `<div class="text-[10px] text-emerald-700">🎁 ${escapeHtml(o.gifts.join(' | '))}</div>` : ''}
                    </td>
                    <td class="p-3 font-mono font-extrabold text-emerald-700 whitespace-nowrap">${formatMoney(o.collection_amount)}</td>
                    <td class="p-3">
                      <select data-order-status="${escapeHtml(o.id)}" class="px-2 py-1 rounded-lg border border-slate-300 text-xs font-bold bg-white">
                        ${['قيد التشغيل', 'تم التسليم', 'ملغي']
                          .map((s) => `<option value="${s}" ${o.status === s ? 'selected' : ''}>${s}</option>`)
                          .join('')}
                      </select>
                    </td>
                    <td class="p-3 text-center whitespace-nowrap space-x-1 space-x-reverse">
                      ${
                        o.needs_review
                          ? `<button data-order-approve="${escapeHtml(o.id)}" class="px-2 py-1 rounded-lg bg-emerald-600 text-white font-bold cursor-pointer" title="اعتماد المراجعة">✓</button>`
                          : ''
                      }
                      <button data-order-delete="${escapeHtml(o.id)}" class="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold cursor-pointer" title="حذف">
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

  // Bind events
  container.querySelectorAll<HTMLButtonElement>('[data-order-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.statusFilter = btn.dataset.orderFilter || 'الكل';
      renderOrdersTab(container);
    });
  });

  const searchEl = container.querySelector<HTMLInputElement>('#ordersSearchInput');
  searchEl?.addEventListener('input', () => {
    state.search = searchEl.value.trim();
    renderOrdersTab(container);
    const nextInput = container.querySelector<HTMLInputElement>('#ordersSearchInput');
    if (nextInput) {
      nextInput.focus();
      nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length);
    }
  });

  container.querySelectorAll<HTMLSelectElement>('[data-order-status]').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const id = sel.dataset.orderStatus!;
      const { error } = await getSupabase().from('bot_orders').update({ status: sel.value }).eq('id', id);
      if (error) showToast('فشل تحديث الحالة', 'error');
      else showToast('تم تحديث حالة الطلبية', 'success');
      await loadOrdersData();
      renderOrdersTab(container);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-order-approve]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.orderApprove!;
      await getSupabase().from('bot_orders').update({ needs_review: false }).eq('id', id);
      showToast('تم اعتماد مراجعة الطلبية', 'success');
      await loadOrdersData();
      renderOrdersTab(container);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-order-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.orderDelete!;
      if (!confirm(`هل تريد حذف الطلبية ${id} نهائياً؟`)) return;
      const { error } = await getSupabase().from('bot_orders').delete().eq('id', id);
      if (error) showToast('فشل الحذف', 'error');
      else showToast('تم حذف الطلبية', 'success');
      await loadOrdersData();
      renderOrdersTab(container);
    });
  });

  container.querySelector('#btnSyncOrdersHistory')?.addEventListener('click', async () => {
    try {
      const res = await workerFetch<{ message: string }>('/api/sync-history', { method: 'POST', body: JSON.stringify({}) });
      showToast(res.message || 'تمت المزامنة الصامتة', 'success');
      await loadOrdersData();
      renderOrdersTab(container);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'فشلت المزامنة', 'error');
    }
  });

  container.querySelector('#btnExportOrdersExcel')?.addEventListener('click', async () => {
    try {
      await workerDownloadExcel('/api/export-excel', 'orders-report.xlsx', filtered.map((o) => o.id));
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'فشل التصدير', 'error');
    }
  });
}
