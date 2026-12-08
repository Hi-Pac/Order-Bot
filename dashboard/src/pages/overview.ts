import { escapeHtml, formatCompactNumber, formatMoney, showToast, toCairoYmd } from '../lib/utils';
import { workerFetch } from '../lib/workerApi';
import { BotSettingsRecord, OrderRecord, OutflowRecord, ReceiptAuditRecord, TransferRecord } from '../types';

export interface OverviewInputs {
  orders: OrderRecord[];
  transfers: TransferRecord[];
  outflows: OutflowRecord[];
  receiptAudits: ReceiptAuditRecord[];
  settings: BotSettingsRecord | null;
  onNavigate: (tab: 'orders' | 'transfers' | 'outflows' | 'reconciliation' | 'audit' | 'settings') => void;
  onRefreshAll: () => Promise<void>;
}

export function computeOfficeWalletLive(
  transfers: TransferRecord[],
  outflows: OutflowRecord[],
  openingBalance = 52317.27,
  openingDateYmd = '2026-11-01'
): { opening: number; inTotal: number; outTotal: number; balance: number } {
  let inTotal = 0;
  for (const t of transfers) {
    if (t.status === 'ملغي') continue;
    const ymd = toCairoYmd(t.message_ts);
    if (ymd && ymd < openingDateYmd) continue;
    const r = (t.recipient || '').toLowerCase();
    const acc = (t.account_type || '').toLowerCase();
    const mk = (t.method_key || '').toLowerCase();
    const md = (t.method || '').toLowerCase();
    if (
      r.includes('أبو العز') ||
      r.includes('ابو العز') ||
      r.includes('عادل') ||
      r.includes('مصنع') ||
      r.includes('خزين') ||
      r.includes('نقد') ||
      acc.includes('خزين') ||
      acc.includes('نقد') ||
      mk === 'نقدي' ||
      mk === 'شيك' ||
      md.includes('نقد') ||
      md.includes('شيك')
    ) {
      continue;
    }
    if (
      acc.startsWith('محفظة_المكتب') ||
      r.includes('محفظة المكتب') ||
      /فو?ا?د[ا]?فون\s*(?:كاش|1|2)/i.test(r)
    ) {
      inTotal += Number(t.amount) || 0;
    }
  }

  let outTotal = 0;
  for (const o of outflows) {
    if (/\[ملغي\]/.test(o.notes || '')) continue;
    const ymd = toCairoYmd(o.message_ts);
    if (ymd && ymd < openingDateYmd) continue;
    const amt = Number(o.amount) || 0;
    const ch = (o.channel || '').toLowerCase();
    const sn = (o.sender || '').toLowerCase();
    const tp = (o.type || '').toLowerCase();
    const nt = (o.notes || '').toLowerCase();
    if (
      ch.includes('أبو العز') ||
      ch.includes('ابو العز') ||
      sn.includes('aboelezz') ||
      tp.includes('أبو العز') ||
      nt.includes('أبو العز') ||
      nt.includes('ابو العز')
    ) {
      continue;
    }
    if (ch.includes('عادل') || sn.includes('adel') || tp.includes('عادل') || nt.includes('عادل')) continue;
    if ((ch.includes('خزين') || (o.method_key || '') === 'نقدي') && !tp.includes('إكرامية')) continue;
    if (
      ch.includes('مكتب') ||
      /فو?ا?د[ا]?فون\s*(?:كاش|1|2)/i.test(ch) ||
      tp.includes('إكرامية') ||
      tp.includes('نقدي')
    ) {
      outTotal += amt;
    }
  }

  return {
    opening: openingBalance,
    inTotal: Math.round(inTotal * 100) / 100,
    outTotal: Math.round(outTotal * 100) / 100,
    balance: Math.round((openingBalance + inTotal - outTotal) * 100) / 100,
  };
}

function build14DayChartSvg(orders: OrderRecord[], transfers: TransferRecord[]): string {
  const days: string[] = [];
  const todayStr = toCairoYmd(new Date());
  const baseMs = new Date(`${todayStr}T00:00:00Z`).getTime();
  for (let i = 13; i >= 0; i--) {
    days.push(new Date(baseMs - i * 86400000).toISOString().slice(0, 10));
  }

  const ordByDay = new Map<string, number>(days.map((d) => [d, 0]));
  const trfByDay = new Map<string, number>(days.map((d) => [d, 0]));

  for (const o of orders) {
    if (o.status === 'ملغي') continue;
    const ymd = toCairoYmd(o.message_ts);
    if (ordByDay.has(ymd)) ordByDay.set(ymd, (ordByDay.get(ymd) || 0) + (Number(o.collection_amount) || 0));
  }
  for (const t of transfers) {
    const ymd = toCairoYmd(t.message_ts);
    if (trfByDay.has(ymd)) trfByDay.set(ymd, (trfByDay.get(ymd) || 0) + (Number(t.amount) || 0));
  }

  const maxVal = Math.max(1000, ...ordByDay.values(), ...trfByDay.values());
  const chartW = 760;
  const chartH = 210;
  const padB = 28;
  const padT = 16;
  const plotH = chartH - padB - padT;
  const colW = chartW / days.length;

  const bars = days
    .map((ymd, idx) => {
      const oVal = ordByDay.get(ymd) || 0;
      const tVal = trfByDay.get(ymd) || 0;
      const oH = Math.max(2, (oVal / maxVal) * plotH);
      const tH = Math.max(2, (tVal / maxVal) * plotH);
      const xBase = idx * colW + 8;
      const label = ymd.slice(5).replace('-', '/');
      return `
        <g>
          <rect x="${xBase}" y="${padT + plotH - oH}" width="${Math.max(8, colW * 0.32)}" height="${oH}" rx="4" fill="#6366f1" opacity="0.88">
            <title>${ymd} | طلبيات: ${formatMoney(oVal)}</title>
          </rect>
          <rect x="${xBase + Math.max(10, colW * 0.36)}" y="${padT + plotH - tH}" width="${Math.max(8, colW * 0.32)}" height="${tH}" rx="4" fill="#10b981" opacity="0.92">
            <title>${ymd} | تحويلات: ${formatMoney(tVal)}</title>
          </rect>
          <text x="${xBase + colW * 0.34}" y="${chartH - 8}" text-anchor="middle" font-size="10" fill="#64748b" font-family="monospace">${label}</text>
        </g>`;
    })
    .join('');

  return `
    <svg viewBox="0 0 ${chartW} ${chartH}" class="w-full h-52 select-none">
      <line x1="0" y1="${padT}" x2="${chartW}" y2="${padT}" stroke="currentColor" opacity="0.08" stroke-dasharray="4 4"/>
      <line x1="0" y1="${padT + plotH / 2}" x2="${chartW}" y2="${padT + plotH / 2}" stroke="currentColor" opacity="0.08" stroke-dasharray="4 4"/>
      <line x1="0" y1="${padT + plotH}" x2="${chartW}" y2="${padT + plotH}" stroke="currentColor" opacity="0.18"/>
      <text x="4" y="${padT + 10}" font-size="10" fill="#94a3b8" font-family="monospace">${formatCompactNumber(maxVal)}</text>
      <text x="4" y="${padT + plotH / 2 + 10}" font-size="10" fill="#94a3b8" font-family="monospace">${formatCompactNumber(maxVal / 2)}</text>
      ${bars}
    </svg>`;
}

export function renderOverviewTab(container: HTMLElement, data: OverviewInputs): void {
  const todayYmd = toCairoYmd(new Date());
  const todayOrders = data.orders.filter((o) => o.status !== 'ملغي' && toCairoYmd(o.message_ts) === todayYmd);
  const todayTransfers = data.transfers.filter((t) => toCairoYmd(t.message_ts) === todayYmd);
  const todayOutflows = data.outflows.filter((o) => !/\[ملغي\]/.test(o.notes || '') && toCairoYmd(o.message_ts) === todayYmd);

  const todayOrdersAmt = todayOrders.reduce((s, o) => s + (Number(o.collection_amount) || 0), 0);
  const todayTransfersAmt = todayTransfers.reduce((s, t) => s + (Number(t.amount) || 0), 0);
  const todayOutflowsAmt = todayOutflows.reduce((s, o) => s + (Number(o.amount) || 0), 0);

  const inProgressOrders = data.orders.filter((o) => o.status === 'قيد التشغيل').length;
  const aiReviewOrders = data.orders.filter((o) => o.needs_review).length;
  const unresolvedReceipts = data.receiptAudits.filter((a) => !a.resolved && a.audit_status !== 'matched').length;

  const opening = Number(data.settings?.office_wallet_opening_balance ?? 52317.27);
  const openingDate = data.settings?.office_wallet_opening_date || '2026-11-01';
  const wallet = computeOfficeWalletLive(data.transfers, data.outflows, opening, openingDate);

  // Payment Channels breakdown
  const channelTotals = new Map<string, number>();
  for (const t of data.transfers) {
    const label = t.recipient || t.method || 'أخرى';
    channelTotals.set(label, (channelTotals.get(label) || 0) + (Number(t.amount) || 0));
  }
  const topChannels = Array.from(channelTotals.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);
  const totalChannelsSum = Math.max(1, topChannels.reduce((s, [, v]) => s + v, 0));

  // Unified Live Activity Feed (latest 10 events across Orders, Transfers, Outflows)
  const feed = [
    ...data.orders.slice(0, 6).map((o) => ({
      ts: new Date(o.message_ts).getTime(),
      icon: 'fa-box-open',
      color: 'bg-indigo-100 text-indigo-700',
      title: `طلبية ${o.customer_name || '-'}`,
      sub: `${o.id} • ${o.message_date} ${o.message_time}`,
      amount: formatMoney(o.collection_amount),
      tab: 'orders' as const,
    })),
    ...data.transfers.slice(0, 6).map((t) => ({
      ts: new Date(t.message_ts).getTime(),
      icon: 'fa-arrow-down-left',
      color: 'bg-emerald-100 text-emerald-700',
      title: `تحويل من ${t.customer_name || '-'}`,
      sub: `${t.recipient || t.method} • ${t.message_date}`,
      amount: `+${formatMoney(t.amount)}`,
      tab: 'transfers' as const,
    })),
    ...data.outflows.slice(0, 4).map((o) => ({
      ts: new Date(o.message_ts).getTime(),
      icon: 'fa-arrow-up-right',
      color: 'bg-rose-100 text-rose-700',
      title: `منصرف: ${o.beneficiary || o.type}`,
      sub: `${o.channel} • ${o.date}`,
      amount: `-${formatMoney(o.amount)}`,
      tab: 'outflows' as const,
    })),
  ]
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 10);

  container.innerHTML = `
    <div class="space-y-6 animate-fade-in">
      <!-- Executive Hero Banner -->
      <div class="rounded-3xl p-6 text-white shadow-xl relative overflow-hidden"
        style="background: linear-gradient(135deg, #0b1726 0%, #0f2942 52%, #065f46 100%);">
        <div class="relative z-10 flex flex-wrap items-center justify-between gap-4">
          <div class="space-y-1">
            <div class="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white/10 border border-white/15 text-[11px] font-bold text-emerald-300">
              <span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
              <span>بث لحظي مباشر • فرع وسط الدلتا (${todayYmd})</span>
            </div>
            <h2 class="text-2xl font-black tracking-tight mt-1">مركز القيادة التنفيذي للطلبيات والسيولة</h2>
            <p class="text-xs text-slate-300">متابعة فورية لرصيد محفظة المكتب، حركة التوريدات اليومية، وتنبيهات الذكاء الاصطناعي</p>
          </div>

          <div class="bg-white/10 backdrop-blur-md border border-white/15 rounded-2xl p-4 min-w-[260px]">
            <p class="text-[11px] text-emerald-200 font-bold">💰 صافي رصيد محفظة المكتب الآن (تقديري)</p>
            <p class="text-2xl font-black font-mono text-white mt-1">${formatMoney(wallet.balance)}</p>
            <div class="flex items-center gap-3 text-[10px] text-slate-200 mt-1.5 font-mono">
              <span>افتتاحي: ${formatCompactNumber(wallet.opening)}</span>
              <span class="text-emerald-300">+${formatCompactNumber(wallet.inTotal)}</span>
              <span class="text-rose-300">-${formatCompactNumber(wallet.outTotal)}</span>
            </div>
          </div>
        </div>

        <!-- Quick Action Strip -->
        <div class="relative z-10 mt-5 pt-4 border-t border-white/10 flex flex-wrap gap-2 text-xs font-bold">
          <button id="ovQuickSyncErp" class="px-3.5 py-2 rounded-xl bg-white/15 hover:bg-white/25 transition cursor-pointer flex items-center gap-1.5">
            <i class="fa-solid fa-cloud-arrow-down text-cyan-300"></i> مزامنة Elharamain ERP
          </button>
          <button id="ovQuickSyncWa" class="px-3.5 py-2 rounded-xl bg-white/15 hover:bg-white/25 transition cursor-pointer flex items-center gap-1.5">
            <i class="fa-brands fa-whatsapp text-emerald-300"></i> مزامنة رسائل واتساب
          </button>
          <button data-ov-nav="audit" class="px-3.5 py-2 rounded-xl bg-white/15 hover:bg-white/25 transition cursor-pointer flex items-center gap-1.5">
            <i class="fa-solid fa-shield-halved text-amber-300"></i> رادار التدقيق والإيصالات
            ${unresolvedReceipts > 0 ? `<span class="px-1.5 py-0.2 rounded-full bg-rose-500 text-white text-[10px] font-mono">${unresolvedReceipts}</span>` : ''}
          </button>
          <button data-ov-nav="reconciliation" class="px-3.5 py-2 rounded-xl bg-white/15 hover:bg-white/25 transition cursor-pointer flex items-center gap-1.5">
            <i class="fa-solid fa-scale-balanced text-violet-300"></i> التسوية الشهرية
          </button>
          <button id="ovQuickSearch" class="mr-auto px-3.5 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 transition cursor-pointer flex items-center gap-2">
            <i class="fa-solid fa-magnifying-glass"></i> بحث سريع شامل <kbd class="px-1.5 py-0.5 rounded bg-slate-950/20 text-[10px] font-mono">Ctrl+K</kbd>
          </button>
        </div>
      </div>

      <!-- Today's Pulse KPI Row -->
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div data-ov-nav="orders" class="kpi-card cursor-pointer bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold text-slate-500">طلبيات اليوم (${todayOrders.length})</span>
            <span class="w-9 h-9 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center"><i class="fa-solid fa-boxes-stacked"></i></span>
          </div>
          <p class="text-2xl font-black font-mono text-indigo-700 mt-2">${formatMoney(todayOrdersAmt)}</p>
          <p class="text-[11px] text-slate-400 mt-1">قيد التشغيل حالياً: <b class="text-amber-600">${inProgressOrders}</b> طلبية</p>
        </div>

        <div data-ov-nav="transfers" class="kpi-card cursor-pointer bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold text-slate-500">تحويلات اليوم (${todayTransfers.length})</span>
            <span class="w-9 h-9 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center"><i class="fa-solid fa-money-bill-trend-up"></i></span>
          </div>
          <p class="text-2xl font-black font-mono text-emerald-700 mt-2">${formatMoney(todayTransfersAmt)}</p>
          <p class="text-[11px] text-slate-400 mt-1">إجمالي الحركات المسجلة: <b>${data.transfers.length}</b></p>
        </div>

        <div data-ov-nav="outflows" class="kpi-card cursor-pointer bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold text-slate-500">منصرف اليوم (${todayOutflows.length})</span>
            <span class="w-9 h-9 rounded-xl bg-rose-50 text-rose-600 flex items-center justify-center"><i class="fa-solid fa-arrow-trend-down"></i></span>
          </div>
          <p class="text-2xl font-black font-mono text-rose-700 mt-2">${formatMoney(todayOutflowsAmt)}</p>
          <p class="text-[11px] text-slate-400 mt-1">إجمالي المنصرف: <b>${data.outflows.length}</b> حركة</p>
        </div>

        <div data-ov-nav="audit" class="kpi-card cursor-pointer bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold text-slate-500">تنبيهات AI وتدقيق الإيصالات</span>
            <span class="w-9 h-9 rounded-xl ${unresolvedReceipts + aiReviewOrders > 0 ? 'bg-amber-100 text-amber-700' : 'bg-emerald-50 text-emerald-600'} flex items-center justify-center"><i class="fa-solid fa-robot"></i></span>
          </div>
          <p class="text-2xl font-black font-mono ${unresolvedReceipts + aiReviewOrders > 0 ? 'text-rose-600' : 'text-emerald-700'} mt-2">${unresolvedReceipts + aiReviewOrders}</p>
          <p class="text-[11px] text-slate-400 mt-1">إيصالات: <b>${unresolvedReceipts}</b> | طلبيات AI: <b>${aiReviewOrders}</b></p>
        </div>
      </div>

      <!-- Charts & Distribution Row -->
      <div class="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div class="lg:col-span-2 bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-3">
          <div class="flex items-center justify-between">
            <div>
              <h3 class="font-extrabold text-sm text-slate-900">📊 حركة الطلبيات مقابل التحويلات (آخر 14 يوماً)</h3>
              <p class="text-[11px] text-slate-500">مرّر المؤشر فوق أي عمود لعرض القيمة الدقيقة لليوم</p>
            </div>
            <div class="flex items-center gap-3 text-[11px] font-bold">
              <span class="flex items-center gap-1.5"><span class="w-3 h-3 rounded bg-indigo-500 inline-block"></span>الطلبيات</span>
              <span class="flex items-center gap-1.5"><span class="w-3 h-3 rounded bg-emerald-500 inline-block"></span>التحويلات</span>
            </div>
          </div>
          ${build14DayChartSvg(data.orders, data.transfers)}
        </div>

        <div class="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-3">
          <h3 class="font-extrabold text-sm text-slate-900">🏦 توزيع التحويلات حسب الحساب المستلم</h3>
          <div class="space-y-3 pt-1">
            ${topChannels
              .map(([label, amt], idx) => {
                const pct = Math.max(4, Math.round((amt / totalChannelsSum) * 100));
                const colors = ['bg-emerald-500', 'bg-indigo-500', 'bg-violet-500', 'bg-amber-500', 'bg-cyan-500', 'bg-rose-500'];
                return `
                  <div class="space-y-1">
                    <div class="flex justify-between text-xs font-bold">
                      <span class="truncate max-w-[160px] text-slate-700">${escapeHtml(label)}</span>
                      <span class="font-mono text-slate-900">${formatMoney(amt)}</span>
                    </div>
                    <div class="w-full h-2 rounded-full bg-slate-100 overflow-hidden">
                      <div class="h-full rounded-full ${colors[idx % colors.length]}" style="width: ${pct}%"></div>
                    </div>
                  </div>`;
              })
              .join('')}
          </div>
        </div>
      </div>

      <!-- Live Activity Stream -->
      <div class="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-3">
        <div class="flex items-center justify-between">
          <h3 class="font-extrabold text-sm text-slate-900">⚡ آخر الحركات الحية عبر كل الجروبات</h3>
          <span class="text-[11px] text-emerald-600 font-bold flex items-center gap-1.5"><span class="w-2 h-2 rounded-full bg-emerald-500 animate-ping"></span>تحديث فوري</span>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-2.5">
          ${feed
            .map(
              (item) => `
            <div data-ov-nav="${item.tab}" class="flex items-center justify-between p-3 rounded-xl border border-slate-100 hover:border-emerald-300 bg-slate-50/60 cursor-pointer transition">
              <div class="flex items-center gap-3 min-w-0">
                <div class="w-9 h-9 rounded-xl ${item.color} flex items-center justify-center shrink-0">
                  <i class="fa-solid ${item.icon}"></i>
                </div>
                <div class="min-w-0">
                  <div class="text-xs font-bold text-slate-900 truncate">${escapeHtml(item.title)}</div>
                  <div class="text-[11px] text-slate-500 truncate">${escapeHtml(item.sub)}</div>
                </div>
              </div>
              <div class="font-mono font-extrabold text-xs text-slate-800 whitespace-nowrap mr-2">${escapeHtml(item.amount)}</div>
            </div>`
            )
            .join('')}
        </div>
      </div>
    </div>`;

  container.querySelectorAll<HTMLElement>('[data-ov-nav]').forEach((el) => {
    el.addEventListener('click', () => {
      const target = el.dataset.ovNav as Parameters<OverviewInputs['onNavigate']>[0];
      if (target) data.onNavigate(target);
    });
  });

  container.querySelector('#ovQuickSearch')?.addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent('open-command-palette'));
  });

  container.querySelector('#ovQuickSyncErp')?.addEventListener('click', async () => {
    try {
      showToast('جاري مزامنة Elharamain ERP...', 'info');
      await workerFetch('/api/erp/sync', { method: 'POST' });
      showToast('تمت مزامنة Elharamain ERP بنجاح ✅', 'success');
      await data.onRefreshAll();
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'فشلت مزامنة ERP', 'error');
    }
  });

  container.querySelector('#ovQuickSyncWa')?.addEventListener('click', async () => {
    try {
      showToast('جاري المزامنة الصامتة لرسائل واتساب...', 'info');
      const res = await workerFetch<{ message: string }>('/api/sync-history', { method: 'POST', body: JSON.stringify({}) });
      showToast(res.message || 'تمت المزامنة الصامتة ✅', 'success');
      await data.onRefreshAll();
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'فشلت المزامنة', 'error');
    }
  });
}
