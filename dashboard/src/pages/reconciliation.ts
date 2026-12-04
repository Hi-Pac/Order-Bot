import { currentMonthYm, downloadCsv, escapeHtml, formatMoney, showToast } from '../lib/utils';
import { workerFetch } from '../lib/workerApi';

interface RecRow {
  name: string;
  phone: string;
  openingBalance: number;
  ordersTotal: number;
  ordersCount: number;
  transfersTotal: number;
  transfersCount: number;
  netBalance: number;
  erpCurrentBalance: number | null;
  status: string;
  isDistributor?: boolean;
  subCustomersRolledUp?: string[];
}

interface RecPayload {
  period: string;
  summary: {
    customersCount: number;
    debtorsCount: number;
    settledCount: number;
    creditCount: number;
    totalOpeningDebt: number;
    totalOrders: number;
    totalTransfers: number;
    totalNetDebt: number;
    lockedAt: string | null;
    erpLastSyncAt: string | null;
  };
  rows: RecRow[];
}

const state = {
  periodYm: currentMonthYm(),
  statusFilter: 'all' as 'all' | 'debt' | 'settled' | 'credit',
  search: '',
  payload: null as RecPayload | null,
  loading: false,
  error: '',
};

export async function renderReconciliationTab(container: HTMLElement, reload = false): Promise<void> {
  if (reload || !state.payload) {
    state.loading = true;
    state.error = '';
    draw(container);
    try {
      state.payload = await workerFetch<RecPayload>(`/api/reconciliation?period=${encodeURIComponent(state.periodYm)}`);
    } catch (e) {
      state.error = e instanceof Error ? e.message : 'تعذر تحميل المطابقة';
    } finally {
      state.loading = false;
    }
  }
  draw(container);
}

function draw(container: HTMLElement): void {
  const s = state.payload?.summary;
  const rows = (state.payload?.rows || []).filter((r) => {
    if (state.statusFilter === 'debt' && !(r.netBalance > 0.5)) return false;
    if (state.statusFilter === 'settled' && Math.abs(r.netBalance) > 0.5) return false;
    if (state.statusFilter === 'credit' && !(r.netBalance < -0.5)) return false;
    if (state.search) {
      const q = state.search.toLowerCase();
      if (!(r.name || '').toLowerCase().includes(q) && !(r.phone || '').includes(q)) return false;
    }
    return true;
  });

  container.innerHTML = `
    <div class="space-y-5 animate-fade-in">
      <div class="bg-white rounded-2xl p-5 shadow-sm border border-slate-200 flex flex-wrap justify-between items-center gap-3">
        <div>
          <h2 class="font-extrabold text-slate-900 text-base">⚖️ المطابقة والتسوية الشهرية الديناميكية (مربوط مع Elharamain ERP)</h2>
          <p class="text-xs text-slate-500 mt-0.5">
            الشهر المحدد: <b class="font-mono text-violet-700">${escapeHtml(state.periodYm)}</b>
            ${s?.erpLastSyncAt ? ` | آخر مزامنة ERP: ${new Date(s.erpLastSyncAt).toLocaleString('en-GB', { timeZone: 'Africa/Cairo' })}` : ''}
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <input id="recMonthPicker" type="month" value="${escapeHtml(state.periodYm)}"
            class="px-3 py-1.5 rounded-xl border border-violet-300 bg-violet-50 text-xs font-bold font-mono text-violet-900" />
          <button id="btnSyncErpRec" class="bg-indigo-600 hover:bg-indigo-700 text-white px-3.5 py-2 rounded-xl text-xs font-bold cursor-pointer">
            <i class="fa-solid fa-cloud-arrow-down"></i> مزامنة ERP
          </button>
          <button id="btnSnapshotErp" class="bg-amber-50 hover:bg-amber-100 text-amber-800 px-3.5 py-2 rounded-xl text-xs font-bold border border-amber-300 cursor-pointer">
            <i class="fa-solid fa-lock"></i> تثبيت أول المدة
          </button>
          <button id="btnExportRecCsv" class="bg-emerald-600 hover:bg-emerald-700 text-white px-3.5 py-2 rounded-xl text-xs font-bold cursor-pointer">
            <i class="fa-solid fa-file-csv"></i> تصدير شيت
          </button>
        </div>
      </div>

      ${state.error ? `<div class="p-4 rounded-2xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold">❌ ${escapeHtml(state.error)}</div>` : ''}

      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">مديونية أول المدة (ERP)</p>
          <p class="text-xl font-black text-slate-800 mt-1 font-mono">${formatMoney(s?.totalOpeningDebt)}</p>
        </div>
        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">(+) طلبيات الشهر</p>
          <p class="text-xl font-black text-indigo-700 mt-1 font-mono">${formatMoney(s?.totalOrders)}</p>
        </div>
        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">(-) تحويلات الشهر</p>
          <p class="text-xl font-black text-emerald-700 mt-1 font-mono">${formatMoney(s?.totalTransfers)}</p>
        </div>
        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">(=) صافي المديونية المستحقة</p>
          <p class="text-xl font-black text-rose-600 mt-1 font-mono">${formatMoney(s?.totalNetDebt)}</p>
        </div>
      </div>

      <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm flex flex-wrap justify-between items-center gap-3">
        <div class="flex flex-wrap gap-1.5 text-xs font-bold">
          ${[
            ['all', `الكل (${state.payload?.rows?.length || 0})`],
            ['debt', `🔴 مدين (${s?.debtorsCount || 0})`],
            ['settled', `🟢 مسدد (${s?.settledCount || 0})`],
            ['credit', `🔵 رصيد مقدم (${s?.creditCount || 0})`],
          ]
            .map(
              ([k, label]) => `
            <button data-rec-stat="${k}" class="px-3 py-1.5 rounded-xl border cursor-pointer ${
                state.statusFilter === k ? 'bg-slate-800 text-white border-slate-800' : 'bg-slate-50 text-slate-700 border-slate-200'
              }">${label}</button>`
            )
            .join('')}
        </div>
        <input id="recSearchInput" type="text" value="${escapeHtml(state.search)}" placeholder="بحث باسم العميل أو الهاتف..."
          class="px-3 py-1.5 text-xs bg-slate-50 border border-slate-300 rounded-xl w-60" />
      </div>

      <div class="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full text-right text-xs">
            <thead class="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
              <tr>
                <th class="p-3">العميل والهاتف</th>
                <th class="p-3">أول المدة</th>
                <th class="p-3">طلبيات الشهر</th>
                <th class="p-3">تحويلات الشهر</th>
                <th class="p-3">صافي المتوقع</th>
                <th class="p-3">رصيد ERP الحالي</th>
                <th class="p-3 text-center">الحالة</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              ${
                state.loading
                  ? '<tr><td colspan="7" class="p-8 text-center text-slate-400 font-bold"><i class="fa-solid fa-spinner fa-spin"></i> جاري الحساب...</td></tr>'
                  : rows.length === 0
                    ? '<tr><td colspan="7" class="p-8 text-center text-slate-400 font-bold">لا توجد بيانات لهذا الشهر</td></tr>'
                    : rows
                        .map(
                          (r) => `
                  <tr class="hover:bg-slate-50/80">
                    <td class="p-3">
                      <div class="font-bold text-slate-900 flex items-center gap-1.5">
                        <span>${escapeHtml(r.name)}</span>
                        ${r.isDistributor ? '<span class="px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800 text-[10px] font-bold">🏢 موزع</span>' : ''}
                      </div>
                      <div class="text-[11px] font-mono text-slate-500">${escapeHtml(r.phone || '-')}</div>
                      ${
                        r.subCustomersRolledUp && r.subCustomersRolledUp.length > 0
                          ? `<div class="text-[10px] text-indigo-700 font-semibold mt-0.5">يشمل عملاءه: ${escapeHtml(r.subCustomersRolledUp.join('، '))}</div>`
                          : ''
                      }
                    </td>
                    <td class="p-3 font-mono">${formatMoney(r.openingBalance)}</td>
                    <td class="p-3 font-mono text-indigo-700">${formatMoney(r.ordersTotal)} (${r.ordersCount})</td>
                    <td class="p-3 font-mono text-emerald-700">${formatMoney(r.transfersTotal)} (${r.transfersCount})</td>
                    <td class="p-3 font-mono font-extrabold ${r.netBalance > 0.5 ? 'text-rose-600' : r.netBalance < -0.5 ? 'text-blue-600' : 'text-emerald-700'}">${formatMoney(r.netBalance)}</td>
                    <td class="p-3 font-mono">${r.erpCurrentBalance !== null ? formatMoney(r.erpCurrentBalance) : '-'}</td>
                    <td class="p-3 text-center font-bold">${escapeHtml(r.status)}</td>
                  </tr>`
                        )
                        .join('')
              }
            </tbody>
          </table>
        </div>
      </div>
    </div>`;

  container.querySelector<HTMLInputElement>('#recMonthPicker')?.addEventListener('change', (e) => {
    const val = (e.target as HTMLInputElement).value;
    if (val) {
      state.periodYm = val;
      void renderReconciliationTab(container, true);
    }
  });

  container.querySelector('#btnSyncErpRec')?.addEventListener('click', async () => {
    try {
      await workerFetch('/api/erp/sync', { method: 'POST' });
      showToast('تمت مزامنة Elharamain ERP بنجاح ✅', 'success');
      await renderReconciliationTab(container, true);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'فشل مزامنة ERP', 'error');
    }
  });

  container.querySelector('#btnSnapshotErp')?.addEventListener('click', async () => {
    if (!confirm(`هل تريد تثبيت أرصدة أول المدة لشهر ${state.periodYm} من Elharamain ERP؟`)) return;
    try {
      const res = await workerFetch<{ customersCount: number }>('/api/reconciliation/snapshot-erp', {
        method: 'POST',
        body: JSON.stringify({ period: state.periodYm }),
      });
      showToast(`تم تثبيت أرصدة ${res.customersCount} عميل لشهر ${state.periodYm} ✅`, 'success');
      await renderReconciliationTab(container, true);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'فشل التثبيت', 'error');
    }
  });

  container.querySelector('#btnExportRecCsv')?.addEventListener('click', () => {
    if (!rows.length) return showToast('لا توجد صفوف للتصدير', 'error');
    downloadCsv(
      `reconciliation-${state.periodYm}.csv`,
      ['العميل', 'الهاتف', 'أول المدة', 'طلبيات الشهر', 'تحويلات الشهر', 'صافي المتوقع', 'رصيد ERP', 'الحالة'],
      rows.map((r) => [
        r.name,
        r.phone || '-',
        r.openingBalance,
        r.ordersTotal,
        r.transfersTotal,
        r.netBalance,
        r.erpCurrentBalance ?? '-',
        r.status,
      ])
    );
    showToast('تم تصدير تقرير التسوية ✅', 'success');
  });

  container.querySelectorAll<HTMLButtonElement>('[data-rec-stat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.statusFilter = (btn.dataset.recStat as typeof state.statusFilter) || 'all';
      draw(container);
    });
  });

  const searchEl = container.querySelector<HTMLInputElement>('#recSearchInput');
  searchEl?.addEventListener('input', () => {
    state.search = searchEl.value.trim();
    draw(container);
    const next = container.querySelector<HTMLInputElement>('#recSearchInput');
    if (next) {
      next.focus();
      next.setSelectionRange(next.value.length, next.value.length);
    }
  });
}
