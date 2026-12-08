import { getSupabase } from '../lib/supabase';
import {
  closeModal,
  copyToClipboard,
  DatePreset,
  escapeHtml,
  formatMoney,
  matchesDatePreset,
  openModal,
  showToast,
  whatsappUrl,
} from '../lib/utils';
import { workerDownloadExcel, workerFetch } from '../lib/workerApi';
import { OrderRecord } from '../types';

const state = {
  all: [] as OrderRecord[],
  statusFilter: 'الكل',
  datePreset: 'all' as DatePreset,
  customFrom: '',
  customTo: '',
  search: '',
};

export function getOrdersCache(): OrderRecord[] {
  return state.all;
}

export function setOrdersSearch(q: string): void {
  state.search = q;
  state.statusFilter = 'الكل';
  state.datePreset = 'all';
}

export async function loadOrdersData(): Promise<OrderRecord[]> {
  const { data, error } = await getSupabase()
    .from('bot_orders')
    .select('*')
    .order('message_ts', { ascending: false })
    .limit(1500);
  if (error) throw error;
  state.all = (data || []) as OrderRecord[];
  const badge = document.getElementById('badgeOrdersCount');
  if (badge) badge.textContent = String(state.all.length);
  return state.all;
}

function openOrderDetailsAndEditModal(order: OrderRecord, onUpdated: () => Promise<void>): void {
  const waLink = whatsappUrl(
    order.phone,
    `مرحباً ${order.customer_name}، بخصوص طلبيتكم رقم ${order.id} (التحصيل: ${order.collection_amount} ج.م)`
  );

  const body = openModal(
    `تفاصيل وتعديل الطلبية — ${order.id}`,
    `
      <form id="editOrderForm" class="space-y-4">
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label class="block font-bold text-slate-600 mb-1">اسم العميل / المحل</label>
            <input name="customer_name" type="text" value="${escapeHtml(order.customer_name)}" class="w-full px-3 py-2 rounded-xl border border-slate-300" />
          </div>
          <div>
            <label class="block font-bold text-slate-600 mb-1">رقم الهاتف</label>
            <input name="phone" type="text" value="${escapeHtml(order.phone)}" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono" />
          </div>
          <div>
            <label class="block font-bold text-slate-600 mb-1">مبلغ التحصيل (ج.م)</label>
            <input name="collection_amount" type="number" step="0.01" value="${Number(order.collection_amount) || 0}" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono font-bold text-emerald-700" />
          </div>
          <div>
            <label class="block font-bold text-slate-600 mb-1">حالة الطلب</label>
            <select name="status" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold">
              ${['قيد التشغيل', 'تم التسليم', 'ملغي']
                .map((s) => `<option value="${s}" ${order.status === s ? 'selected' : ''}>${s}</option>`)
                .join('')}
            </select>
          </div>
        </div>
        <div>
          <label class="block font-bold text-slate-600 mb-1">العنوان</label>
          <input name="address" type="text" value="${escapeHtml(order.address)}" class="w-full px-3 py-2 rounded-xl border border-slate-300" />
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-slate-50 p-3 rounded-2xl border border-slate-200">
          <div>
            <div class="font-bold text-slate-700 mb-1">📩 نص رسالة الواتساب (الجزء 1):</div>
            <pre class="whitespace-pre-wrap text-[11px] text-slate-600 font-sans leading-relaxed">${escapeHtml(order.raw_part1 || '-')}</pre>
          </div>
          <div>
            <div class="font-bold text-slate-700 mb-1">💰 نص التحصيل (الجزء 2):</div>
            <pre class="whitespace-pre-wrap text-[11px] text-slate-600 font-sans leading-relaxed">${escapeHtml(order.raw_part2 || '-')}</pre>
          </div>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200">
          <div class="flex gap-2">
            ${
              waLink
                ? `<a href="${waLink}" target="_blank" rel="noopener" class="px-3 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 font-bold flex items-center gap-1.5">
                    <i class="fa-brands fa-whatsapp text-sm"></i> تواصل واتساب
                  </a>`
                : ''
            }
            <button id="btnCopyOrderCard" type="button" class="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold cursor-pointer">
              <i class="fa-regular fa-copy"></i> نسخ الملخص
            </button>
          </div>
          <button type="submit" class="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold cursor-pointer">
            <i class="fa-solid fa-floppy-disk"></i> حفظ التعديلات
          </button>
        </div>
      </form>`
  );

  body.querySelector('#btnCopyOrderCard')?.addEventListener('click', () => {
    const itemsText = (order.items || []).map((i) => `• ${i.raw || `${i.quantity} ${i.description}`}`).join('\n');
    const summary = `📌 كود الطلب: ${order.id}\n👤 العميل: ${order.customer_name} (${order.phone || '-'})\n📍 العنوان: ${order.address || '-'}\n📦 الأصناف:\n${itemsText}\n💰 التحصيل: ${order.collection_amount} ج.م`;
    copyToClipboard(summary, 'تم نسخ بطاقة الطلبية بنجاح');
  });

  body.querySelector<HTMLFormElement>('#editOrderForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target as HTMLFormElement);
    const patch = {
      customer_name: String(fd.get('customer_name') || '').trim(),
      phone: String(fd.get('phone') || '').trim(),
      address: String(fd.get('address') || '').trim(),
      collection_amount: Number(fd.get('collection_amount')) || 0,
      status: String(fd.get('status') || order.status),
      is_edited: true,
      needs_review: false,
    };
    const { error } = await getSupabase().from('bot_orders').update(patch).eq('id', order.id);
    if (error) {
      showToast(`تعذر الحفظ: ${error.message}`, 'error');
      return;
    }
    showToast('تم حفظ تعديلات الطلبية في Supabase ✅', 'success');
    closeModal();
    await onUpdated();
  });
}

export function renderOrdersTab(container: HTMLElement): void {
  const filtered = state.all.filter((o) => {
    if (!matchesDatePreset(o.message_ts, state.datePreset, state.customFrom, state.customTo)) return false;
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
  const totalBags = filtered.reduce(
    (sum, o) => sum + (o.items || []).reduce((s, it) => s + (Number(it.quantity) || 0), 0),
    0
  );
  const inProgress = filtered.filter((o) => o.status === 'قيد التشغيل').length;
  const reviewCount = state.all.filter((o) => o.needs_review).length;

  container.innerHTML = `
    <div class="space-y-5 animate-fade-in">
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">الطلبيات المعروضة</p>
          <p class="text-2xl font-black text-slate-900 mt-1 font-mono">${filtered.length}</p>
          <p class="text-[11px] text-slate-400">إجمالي الشكائر/البستلات: <b>${totalBags.toLocaleString('en-US')}</b></p>
        </div>
        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">إجمالي المطلوب تحصيله</p>
          <p class="text-2xl font-black text-emerald-700 mt-1 font-mono">${formatMoney(totalCollection)}</p>
        </div>
        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">قيد التشغيل</p>
          <p class="text-2xl font-black text-amber-600 mt-1 font-mono">${inProgress}</p>
        </div>
        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">طلبيات AI للمراجعة</p>
          <p class="text-2xl font-black ${reviewCount > 0 ? 'text-rose-600' : 'text-slate-400'} mt-1 font-mono">${reviewCount}</p>
        </div>
      </div>

      <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-1.5 text-xs font-bold">
            ${['الكل', 'قيد التشغيل', 'تم التسليم', 'ملغي', 'يحتاج مراجعة']
              .map(
                (st) => `
              <button data-order-filter="${st}" class="px-3 py-1.5 rounded-xl border transition cursor-pointer ${
                  state.statusFilter === st
                    ? 'bg-emerald-700 text-white border-emerald-700 shadow-sm'
                    : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                }">${st}${st === 'يحتاج مراجعة' && reviewCount > 0 ? ` (${reviewCount})` : ''}</button>`
              )
              .join('')}
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <input id="ordersSearchInput" type="text" value="${escapeHtml(state.search)}"
              placeholder="بحث بالعميل أو الهاتف أو الكود..."
              class="px-3 py-1.5 text-xs bg-slate-50 border border-slate-300 rounded-xl outline-none focus:border-emerald-600 w-56" />
            <button id="btnSyncOrdersHistory" class="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold cursor-pointer">
              <i class="fa-solid fa-rotate"></i> مزامنة صامتة
            </button>
            <button id="btnExportOrdersExcel" class="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer">
              <i class="fa-solid fa-file-excel"></i> تصدير Excel
            </button>
          </div>
        </div>

        <!-- Date Range Filter Bar -->
        <div class="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100 text-xs">
          <span class="font-bold text-slate-500">الفترة:</span>
          ${(
            [
              ['all', 'الكل'],
              ['today', 'اليوم'],
              ['yesterday', 'أمس'],
              ['7d', 'آخر 7 أيام'],
              ['month', 'هذا الشهر'],
            ] as const
          )
            .map(
              ([k, lbl]) => `
            <button data-order-date="${k}" class="px-2.5 py-1 rounded-lg font-bold border cursor-pointer ${
                state.datePreset === k ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-slate-50 text-slate-600 border-slate-200'
              }">${lbl}</button>`
            )
            .join('')}
          <div class="flex items-center gap-1.5 mr-auto">
            <input id="ordFromDate" type="date" value="${escapeHtml(state.customFrom)}" class="px-2 py-1 rounded-lg border border-slate-300 font-mono text-[11px]" />
            <span class="text-slate-400">←</span>
            <input id="ordToDate" type="date" value="${escapeHtml(state.customTo)}" class="px-2 py-1 rounded-lg border border-slate-300 font-mono text-[11px]" />
          </div>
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
                  ? '<tr><td colspan="7" class="p-8 text-center text-slate-400 font-bold">لا توجد طلبيات مطابقة للفلاتر المحددة</td></tr>'
                  : filtered
                      .map((o) => {
                        const wa = whatsappUrl(o.phone);
                        return `
                  <tr class="hover:bg-slate-50/80 ${o.needs_review ? 'bg-amber-50/40' : ''}">
                    <td class="p-3 whitespace-nowrap">
                      <div class="font-mono font-bold text-slate-900">${escapeHtml(o.id)}</div>
                      <div class="text-[11px] text-slate-500">${escapeHtml(o.message_date)} ${escapeHtml(o.message_time)}</div>
                      <div class="flex flex-wrap gap-1 mt-1">
                        ${o.is_edited ? '<span class="px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 text-[10px] font-bold">مُعدّل</span>' : ''}
                        ${o.ai_parsed ? `<span class="px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 text-[10px] font-bold">AI ${Math.round((o.ai_confidence || 0) * 100)}%</span>` : ''}
                        ${o.needs_review ? '<span class="px-1.5 py-0.5 rounded bg-amber-200 text-amber-900 text-[10px] font-bold">⚠️ مراجعة</span>' : ''}
                      </div>
                    </td>
                    <td class="p-3">
                      <div class="font-bold text-slate-900">${escapeHtml(o.customer_name || '-')}</div>
                      <div class="flex items-center gap-1.5 mt-0.5">
                        <span class="font-mono text-slate-500">${escapeHtml(o.phone || '-')}</span>
                        ${wa ? `<a href="${wa}" target="_blank" rel="noopener" class="text-emerald-600 hover:text-emerald-700" title="مراسلة العميل واتساب"><i class="fa-brands fa-whatsapp text-sm"></i></a>` : ''}
                      </div>
                    </td>
                    <td class="p-3 max-w-[180px] text-slate-700">${escapeHtml(o.address || '-')}</td>
                    <td class="p-3 max-w-xs">
                      <div class="space-y-0.5">
                        ${(o.items || []).map((i) => `<div>• ${escapeHtml(i.raw || `${i.quantity} ${i.description}`)}</div>`).join('') || '<span class="text-slate-400">-</span>'}
                      </div>
                      ${o.weight ? `<div class="text-[10px] text-slate-500 mt-0.5">وزن: ${escapeHtml(o.weight)} ${o.texture ? `| ${escapeHtml(o.texture)}` : ''}</div>` : ''}
                      ${(o.gifts || []).length ? `<div class="text-[10px] text-emerald-700 font-semibold">🎁 ${escapeHtml(o.gifts.join(' | '))}</div>` : ''}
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
                      <button data-order-edit="${escapeHtml(o.id)}" class="px-2 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-bold cursor-pointer" title="تفاصيل وتعديل">
                        <i class="fa-solid fa-pen-to-square"></i>
                      </button>
                      <button data-order-delete="${escapeHtml(o.id)}" class="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold cursor-pointer" title="حذف">
                        <i class="fa-solid fa-trash"></i>
                      </button>
                    </td>
                  </tr>`;
                      })
                      .join('')
              }
            </tbody>
          </table>
        </div>
      </div>
    </div>`;

  container.querySelectorAll<HTMLButtonElement>('[data-order-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.statusFilter = btn.dataset.orderFilter || 'الكل';
      renderOrdersTab(container);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-order-date]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.datePreset = (btn.dataset.orderDate as DatePreset) || 'all';
      state.customFrom = '';
      state.customTo = '';
      renderOrdersTab(container);
    });
  });

  container.querySelector<HTMLInputElement>('#ordFromDate')?.addEventListener('change', (e) => {
    state.customFrom = (e.target as HTMLInputElement).value;
    state.datePreset = 'all';
    renderOrdersTab(container);
  });
  container.querySelector<HTMLInputElement>('#ordToDate')?.addEventListener('change', (e) => {
    state.customTo = (e.target as HTMLInputElement).value;
    state.datePreset = 'all';
    renderOrdersTab(container);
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
      else showToast('تم تحديث حالة الطلبية ✅', 'success');
      await loadOrdersData();
      renderOrdersTab(container);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-order-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = state.all.find((o) => o.id === btn.dataset.orderEdit);
      if (target) {
        openOrderDetailsAndEditModal(target, async () => {
          await loadOrdersData();
          renderOrdersTab(container);
        });
      }
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-order-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.orderDelete!;
      if (!confirm(`هل تريد حذف الطلبية ${id} نهائياً؟`)) return;
      const target = state.all.find((o) => o.id === id);
      const msgIds = [target?.part1_msg_id, target?.part2_msg_id]
        .map((m) => String(m || '').trim())
        .filter(Boolean);
      if (msgIds.length) {
        await getSupabase()
          .from('bot_deleted_msg_ids')
          .upsert(
            msgIds.map((msg_id) => ({ msg_id })),
            { onConflict: 'msg_id' }
          );
      }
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
