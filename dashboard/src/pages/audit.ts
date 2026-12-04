import { getSupabase } from '../lib/supabase';
import { escapeHtml, formatMoney, openModal, showToast } from '../lib/utils';
import { workerDownloadExcel, workerFetch } from '../lib/workerApi';
import { ReceiptAuditRecord } from '../types';

interface AuditRow extends Record<string, unknown> {
  auditKey?: string;
  auditStatus?: string;
  ymd?: string;
  customerName?: string;
  botCustomerRaw?: string;
  erpCustomerName?: string;
  erpCustomerId?: string | null;
  erpIsKnownDistributor?: boolean;
  botId?: string;
  botDate?: string;
  botAmount?: number | null;
  botStatus?: string;
  botChannel?: string;
  botRawText?: string;
  erpSerial?: string;
  erpId?: string;
  erpDate?: string;
  erpAmount?: number | null;
  erpStatus?: string;
  erpMethod?: string;
  erpCategory?: string;
  diff?: number;
  note?: string;
  isResolved?: boolean;
  resolvedNote?: string;
}

interface DistributorSuggestion {
  kind: 'new_sub_customer' | 'new_distributor';
  erpCustomerId: string | null;
  erpCustomerName: string;
  suggestedSubCustomers: Array<{
    botName: string;
    hitsCount: number;
    sampleAmount: number;
    sampleDate: string;
    hasOwnErpAccount: boolean;
  }>;
  totalHits: number;
  confidence: 'high' | 'medium';
  reason: string;
}

interface AuditReport {
  range: { from: string; to: string };
  includeCashCollections?: boolean;
  erpLastSyncAt?: string | null;
  aliasesCount?: number;
  resolutionsCount?: number;
  distributorSuggestions?: DistributorSuggestion[];
  distributorGroups?: Array<{ distributor: string; subCustomers: string[] }>;
  summary: {
    orders: Record<string, number>;
    transfers: Record<string, number>;
    outflows: Record<string, number>;
    wallet: {
      openingBalance: number;
      botOfficeIn: number;
      botOfficeOut: number;
      botWalletBalance: number;
      erpWalletIn?: number;
      erpWalletOut?: number;
      erpLatestWalletBal: number | null;
      walletVariance?: number | null;
      botFactoryTotal: number;
      erpFactoryTotal: number;
      erpFactoryWallet?: number;
      botDirectBankFactory?: number;
      erpFactoryBank?: number;
      erpFactoryCash?: number;
    };
  };
  ordersAudit: AuditRow[];
  transfersAudit: AuditRow[];
  outflowsAudit: AuditRow[];
}

const PAGE_SIZE = 100;

const state = {
  subTab: 'orders' as 'orders' | 'transfers' | 'outflows' | 'receipts',
  statusFilter: 'issues',
  hideResolved: true,
  includeCash: false,
  search: '',
  from: '2026-11-01',
  to: '',
  page: 1,
  showAll: false,
  report: null as AuditReport | null,
  receiptAudits: [] as ReceiptAuditRecord[],
  loading: false,
  syncingFresh: false,
  error: '',
};

export function getReceiptAuditsCache(): ReceiptAuditRecord[] {
  return state.receiptAudits;
}

export async function loadReceiptAuditsData(): Promise<ReceiptAuditRecord[]> {
  const { data, error } = await getSupabase()
    .from('bot_receipt_audits')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(300);
  if (error) throw error;
  state.receiptAudits = (data || []) as ReceiptAuditRecord[];
  const unresolved = state.receiptAudits.filter((a) => !a.resolved && a.audit_status !== 'matched').length;
  const badge = document.getElementById('badgeAuditIssues');
  if (badge) {
    badge.textContent = String(unresolved);
    badge.classList.toggle('hidden', unresolved === 0);
  }
  return state.receiptAudits;
}

export async function renderAuditTab(container: HTMLElement, reload = false, freshErp = false): Promise<void> {
  if (reload || freshErp || !state.report) {
    state.loading = true;
    state.syncingFresh = freshErp;
    state.error = '';
    draw(container);
    try {
      await loadReceiptAuditsData();
      const qs = new URLSearchParams({
        from: state.from,
        to: state.to,
        includeCash: String(state.includeCash),
        fresh: String(freshErp),
      });
      state.report = await workerFetch<AuditReport>(`/api/audit?${qs.toString()}`);
      state.page = 1;
    } catch (e) {
      state.error = e instanceof Error ? e.message : 'تعذر تشغيل رادار التدقيق';
    } finally {
      state.loading = false;
      state.syncingFresh = false;
    }
  }
  draw(container);
}

function getActiveRows(): AuditRow[] {
  if (state.subTab === 'orders') return state.report?.ordersAudit || [];
  if (state.subTab === 'transfers') return state.report?.transfersAudit || [];
  if (state.subTab === 'outflows') return state.report?.outflowsAudit || [];
  return [];
}

function formatSyncTime(iso?: string | null): string {
  if (!iso) return 'لم تتم المزامنة بعد';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('ar-EG', {
    timeZone: 'Africa/Cairo',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function draw(container: HTMLElement): void {
  const w = state.report?.summary?.wallet;
  const ordSum = state.report?.summary?.orders || {};
  const trfSum = state.report?.summary?.transfers || {};
  const outSum = state.report?.summary?.outflows || {};
  const unresolvedReceipts = state.receiptAudits.filter((a) => !a.resolved && a.audit_status !== 'matched').length;
  const totalOpenIssues =
    (ordSum.unresolvedIssues || 0) +
    (trfSum.unresolvedIssues || 0) +
    (outSum.unresolvedIssues || 0) +
    unresolvedReceipts;

  const rawRows = getActiveRows();
  const filteredRows = rawRows.filter((r) => {
    const st = String(r.auditStatus || '');
    if (state.hideResolved && r.isResolved && state.statusFilter !== 'all') return false;
    if (state.statusFilter === 'issues' && st === 'matched') return false;
    if (state.statusFilter !== 'all' && state.statusFilter !== 'issues' && st !== state.statusFilter) return false;
    if (state.search) {
      const q = state.search.toLowerCase();
      const hay = `${r.customerName || ''} ${r.botCustomerRaw || ''} ${r.erpCustomerName || ''} ${r.botId || ''} ${r.erpSerial || ''} ${r.erpId || ''} ${r.note || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  if (state.page > totalPages) state.page = totalPages;
  const displayRows = state.showAll
    ? filteredRows
    : filteredRows.slice((state.page - 1) * PAGE_SIZE, state.page * PAGE_SIZE);

  // Build context-aware filter pills with exact live counts!
  const countMap = rawRows.reduce<Record<string, number>>((acc, r) => {
    if (state.hideResolved && r.isResolved) return acc;
    const st = String(r.auditStatus || '');
    acc[st] = (acc[st] || 0) + 1;
    if (st !== 'matched') acc.issues = (acc.issues || 0) + 1;
    acc.all = (acc.all || 0) + 1;
    return acc;
  }, {});

  const filterDefs: Array<[string, string]> =
    state.subTab === 'orders'
      ? [
          ['issues', '⚠️ المشاكل المفتوحة'],
          ['all', 'الكل'],
          ['suggested_match', '🔗 تطابق مقترح'],
          ['missing_bot_amount', '⚠️ ناقص مبلغ البوت'],
          ['amount_mismatch', '💰 فرق مبلغ'],
          ['status_mismatch', '🔄 فرق حالة'],
          ['cancelled_unmarked', '🚫 لاغي غير مُعلّم'],
          ['missing_in_erp', '❌ ناقص بالـ ERP'],
          ['missing_in_bot', 'ℹ️ ناقص بالبوت'],
          ['matched', '✅ مطابق'],
        ]
      : state.subTab === 'transfers'
        ? [
            ['issues', '⚠️ المشاكل المفتوحة'],
            ['all', 'الكل'],
            ['suggested_match', '🔗 تطابق مقترح'],
            ['channel_mismatch', '🏦 فرق قناة دفع'],
            ['amount_mismatch', '💰 فرق مبلغ'],
            ['missing_in_erp', '❌ ناقص بالـ ERP'],
            ['missing_in_bot', 'ℹ️ ناقص بالبوت'],
            ['matched', '✅ مطابق'],
          ]
        : [
            ['issues', '⚠️ المشاكل المفتوحة'],
            ['all', 'الكل'],
            ['missing_in_erp', '❌ ناقص بالـ ERP'],
            ['missing_in_bot', 'ℹ️ ناقص بالبوت'],
            ['matched', '✅ مطابق'],
          ];

  container.innerHTML = `
    <div class="space-y-5 animate-fade-in">
      <!-- Executive Control Header -->
      <div class="bg-white rounded-2xl p-5 border border-slate-200 shadow-sm space-y-3">
        <div class="flex flex-wrap justify-between items-start gap-3">
          <div>
            <h2 class="font-extrabold text-slate-900 text-base flex items-center gap-2">
              <span>🛡️ رادار الرقابة المتبادلة المغلقة (البوت ↔ Elharamain ERP ↔ Gemini Vision)</span>
            </h2>
            <p class="text-xs text-slate-500 mt-0.5">
              مطابقة ذكية على مرحلتين + تجميع دفعات نفس اليوم + كشف الأسماء المستعارة + تدقيق المنصرف والإيصالات
              <span class="mx-1.5 text-slate-300">|</span>
              <span class="font-bold text-indigo-600">آخر مزامنة ERP: ${escapeHtml(formatSyncTime(state.report?.erpLastSyncAt))}</span>
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <input id="auditFromInput" type="date" value="${escapeHtml(state.from)}" class="px-2.5 py-1.5 rounded-xl border border-slate-300 font-mono" />
            <input id="auditToInput" type="date" value="${escapeHtml(state.to)}" class="px-2.5 py-1.5 rounded-xl border border-slate-300 font-mono" />
            <button id="btnFreshSyncAudit" class="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold cursor-pointer ${state.loading ? 'opacity-60 pointer-events-none' : ''}">
              <i class="fa-solid fa-cloud-arrow-down ${state.syncingFresh ? 'animate-bounce' : ''}"></i> ${state.syncingFresh ? 'جاري المزامنة...' : 'مزامنة ERP وفحص'}
            </button>
            <button id="btnRunAudit" class="px-3 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-700 text-white font-bold cursor-pointer">
              <i class="fa-solid fa-magnifying-glass-chart"></i> فحص
            </button>
          </div>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100 text-xs font-bold">
          <div class="flex flex-wrap items-center gap-2">
            <button id="btnSyncAuditStatuses" class="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer">
              <i class="fa-solid fa-arrows-rotate"></i> مزامنة حالات الطلبيات (${ordSum.status_mismatch || 0})
            </button>
            <button id="btnExportAuditExcel" class="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-900 text-white cursor-pointer">
              <i class="fa-solid fa-file-excel text-emerald-400"></i> تصدير تقرير Excel
            </button>
            <button id="btnSendAuditTelegram" class="px-3 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-700 text-white cursor-pointer">
              <i class="fa-brands fa-telegram"></i> إرسال ملخص لـ Telegram
            </button>
          </div>
          <div class="flex items-center gap-3 text-[11px] text-slate-500">
            <span>🔗 أسماء مستعارة متعلّمة: <b class="text-slate-800">${state.report?.aliasesCount || 0}</b></span>
            <span>✅ ملاحظات مغلقة: <b class="text-emerald-700">${state.report?.resolutionsCount || 0}</b></span>
          </div>
        </div>
      </div>

      ${state.loading ? `<div class="p-4 rounded-2xl bg-indigo-50 border border-indigo-200 text-indigo-800 text-xs font-bold flex items-center gap-2"><i class="fa-solid fa-spinner animate-spin"></i> جاري تشغيل محرك التدقيق العابر ومطابقة السجلات...</div>` : ''}
      ${state.error ? `<div class="p-4 rounded-2xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold">❌ ${escapeHtml(state.error)}</div>` : ''}

      <!-- Auto-Discovered Distributors & New Sub-Customers Smart Banner -->
      ${
        (state.report?.distributorSuggestions || []).length > 0
          ? `<div class="bg-gradient-to-l from-indigo-50 via-violet-50 to-white rounded-2xl p-4 border border-indigo-200 shadow-sm space-y-3">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 class="font-extrabold text-indigo-950 text-sm">🌟 الاكتشاف التلقائي للموزعين والعملاء الفرعيين (${state.report!.distributorSuggestions!.length})</h3>
                  <p class="text-[11px] text-slate-600">رصد البوت عملاء بالـ ERP تتطابق فواتيرهم مع أكثر من اسم عميل مختلف على الواتساب — اضغط اعتماد لضمّهم تلقائياً في التدقيق والتسوية الشهرية</p>
                </div>
                <span class="text-[11px] font-bold px-2.5 py-1 rounded-full bg-indigo-100 text-indigo-800">الموزعون الحاليون: ${(state.report?.distributorGroups || []).map((g) => escapeHtml(g.distributor)).join(' • ') || '-'}</span>
              </div>
              <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                ${state.report!.distributorSuggestions!
                  .slice(0, 6)
                  .map(
                    (sug, sIdx) => `
                  <div class="bg-white rounded-xl p-3 border ${sug.kind === 'new_sub_customer' ? 'border-emerald-200' : 'border-violet-200'} space-y-2">
                    <div class="flex items-start justify-between gap-2">
                      <div>
                        <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${sug.kind === 'new_sub_customer' ? 'bg-emerald-100 text-emerald-800' : 'bg-violet-100 text-violet-800'}">
                          ${sug.kind === 'new_sub_customer' ? '🏢 عميل فرعي جديد لموزع مسجل' : '🌟 مرشّح كموزع جديد'}
                        </span>
                        <div class="font-extrabold text-slate-900 text-sm mt-1">${escapeHtml(sug.erpCustomerName)}</div>
                        <div class="text-[11px] text-slate-500">${escapeHtml(sug.reason)}</div>
                      </div>
                      <button data-approve-dist="${sIdx}" class="px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-bold cursor-pointer whitespace-nowrap">
                        ✓ اعتماد الكل
                      </button>
                    </div>
                    <div class="flex flex-wrap gap-1.5 pt-1">
                      ${sug.suggestedSubCustomers
                        .map(
                          (sub, subIdx) => `
                        <button data-approve-one-sub="${sIdx}:${subIdx}" class="px-2 py-1 rounded-lg border border-slate-200 hover:border-indigo-400 bg-slate-50 text-[11px] font-bold text-slate-700 cursor-pointer flex items-center gap-1" title="اضغط لضمّ هذا العميل فقط للموزع ${escapeHtml(sug.erpCustomerName)}">
                          <span>+ ${escapeHtml(sub.botName)}</span>
                          <span class="font-mono text-[10px] text-indigo-600">(${formatMoney(sub.sampleAmount)})</span>
                        </button>`
                        )
                        .join('')}
                    </div>
                  </div>`
                  )
                  .join('')}
              </div>
            </div>`
          : ''
      }

      <!-- 4 Apples-to-Apples Executive KPI Cards -->
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">رصيد محفظة المكتب (البوت)</p>
          <p class="text-xl font-black text-emerald-700 mt-1 font-mono">${formatMoney(w?.botWalletBalance)}</p>
          <p class="text-[11px] text-slate-400 font-mono">افتتاحي: ${formatMoney(w?.openingBalance)}</p>
        </div>

        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">رصيد المحفظة الرسمي بالـ ERP</p>
          <p class="text-xl font-black text-indigo-700 mt-1 font-mono">${w?.erpLatestWalletBal !== null && w?.erpLatestWalletBal !== undefined ? formatMoney(w.erpLatestWalletBal) : '-'}</p>
          ${
            w?.walletVariance !== null && w?.walletVariance !== undefined
              ? Math.abs(w.walletVariance) < 0.01
                ? '<p class="text-[11px] font-bold text-emerald-600 mt-0.5">✅ متطابق 100% مع البوت (فرق 0)</p>'
                : `<p class="text-[11px] font-bold text-rose-600 mt-0.5">🚨 فرق: ${formatMoney(w.walletVariance)}</p>`
              : ''
          }
        </div>

        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">تحويلات المصنع (مقارنة متكافئة)</p>
          <div class="mt-1 space-y-0.5 text-[11px] font-mono">
            <div class="flex justify-between"><span class="text-slate-500 font-sans">محافظ:</span><b class="text-slate-900">${formatMoney(w?.botFactoryTotal)} / ${formatMoney(w?.erpFactoryWallet)}</b></div>
            <div class="flex justify-between"><span class="text-slate-500 font-sans">بنكي مباشر:</span><b class="text-indigo-700">${formatMoney(w?.botDirectBankFactory)} / ${formatMoney(w?.erpFactoryBank)}</b></div>
            <div class="flex justify-between text-slate-400"><span class="font-sans">نقدي المصنع (ERP):</span><span>${formatMoney(w?.erpFactoryCash)}</span></div>
          </div>
        </div>

        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">فروقات مفتوحة تحتاج مراجعة</p>
          <p class="text-xl font-black ${totalOpenIssues > 0 ? 'text-amber-600' : 'text-emerald-700'} mt-1 font-mono">${totalOpenIssues}</p>
          <p class="text-[11px] text-slate-500">طلبيات ${ordSum.unresolvedIssues || 0} • تحويلات ${trfSum.unresolvedIssues || 0} • منصرف ${outSum.unresolvedIssues || 0} • إيصالات ${unresolvedReceipts}</p>
        </div>
      </div>

      <!-- Tabs, Search, Cash Toggle & Filter Bar -->
      <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap gap-2 text-xs font-bold">
            <button data-audit-sub="orders" class="px-3.5 py-2 rounded-xl cursor-pointer flex items-center gap-1.5 ${state.subTab === 'orders' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700'}">
              <span>📦 الطلبيات vs ERP</span>
              ${(ordSum.unresolvedIssues || 0) > 0 ? `<span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono ${state.subTab === 'orders' ? 'bg-amber-400 text-slate-950' : 'bg-amber-100 text-amber-800'}">${ordSum.unresolvedIssues}</span>` : ''}
            </button>
            <button data-audit-sub="transfers" class="px-3.5 py-2 rounded-xl cursor-pointer flex items-center gap-1.5 ${state.subTab === 'transfers' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700'}">
              <span>💸 التحويلات vs ERP</span>
              ${(trfSum.unresolvedIssues || 0) > 0 ? `<span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono ${state.subTab === 'transfers' ? 'bg-amber-400 text-slate-950' : 'bg-amber-100 text-amber-800'}">${trfSum.unresolvedIssues}</span>` : ''}
            </button>
            <button data-audit-sub="outflows" class="px-3.5 py-2 rounded-xl cursor-pointer flex items-center gap-1.5 ${state.subTab === 'outflows' ? 'bg-rose-700 text-white' : 'bg-rose-50 text-rose-800'}">
              <span>📤 المنصرف والمحفظة</span>
              ${(outSum.unresolvedIssues || 0) > 0 ? `<span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono ${state.subTab === 'outflows' ? 'bg-white text-rose-700' : 'bg-rose-200 text-rose-900'}">${outSum.unresolvedIssues}</span>` : '<span class="text-[10px]">✅</span>'}
            </button>
            <button data-audit-sub="receipts" class="px-3.5 py-2 rounded-xl cursor-pointer flex items-center gap-1.5 ${state.subTab === 'receipts' ? 'bg-violet-700 text-white' : 'bg-violet-50 text-violet-800'}">
              <span>👁️ إيصالات Gemini Vision</span>
              <span class="px-1.5 py-0.2 rounded-full text-[10px] font-mono ${state.subTab === 'receipts' ? 'bg-white/20 text-white' : 'bg-violet-200 text-violet-900'}">${state.receiptAudits.length}</span>
            </button>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            ${
              state.subTab === 'receipts'
                ? `<label class="px-3 py-1.5 rounded-xl bg-violet-600 hover:bg-violet-700 text-white text-xs font-bold cursor-pointer">
                    <i class="fa-solid fa-upload"></i> اختبار فحص صورة/PDF
                    <input id="visionUploadInput" type="file" accept="image/*,application/pdf" class="hidden" />
                  </label>`
                : `<input id="auditSearchInput" type="text" value="${escapeHtml(state.search)}" placeholder="بحث بالعميل، الكود، أو الملاحظة..." class="px-3 py-1.5 rounded-xl border border-slate-300 text-xs w-60" />`
            }
          </div>
        </div>

        ${
          state.subTab !== 'receipts'
            ? `<div class="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-slate-100">
                <div class="flex flex-wrap gap-1.5 text-xs font-bold">
                  ${filterDefs
                    .map(([k, lbl]) => {
                      const cnt = k === 'all' ? rawRows.length : countMap[k] || 0;
                      return `
                        <button data-audit-filter="${k}" class="px-2.5 py-1 rounded-lg border cursor-pointer transition ${
                          state.statusFilter === k ? 'bg-cyan-700 text-white border-cyan-700' : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                        }">${lbl} <span class="font-mono opacity-80">(${cnt})</span></button>`;
                    })
                    .join('')}
                </div>

                <div class="flex flex-wrap items-center gap-3 text-xs font-bold text-slate-600">
                  <label class="flex items-center gap-1.5 cursor-pointer">
                    <input id="chkHideResolved" type="checkbox" ${state.hideResolved ? 'checked' : ''} class="rounded" />
                    <span>إخفاء المغلقة</span>
                  </label>
                  ${
                    state.subTab === 'transfers'
                      ? `<label class="flex items-center gap-1.5 cursor-pointer text-indigo-700" title="التحصيلات النقدية لا تُرسل عادة في جروب التحويلات">
                          <input id="chkIncludeCash" type="checkbox" ${state.includeCash ? 'checked' : ''} class="rounded" />
                          <span>إظهار النقدي (${trfSum.excludedCashCount || 0} • ${formatMoney(trfSum.excludedCashTotal || 0)})</span>
                        </label>`
                      : ''
                  }
                </div>
              </div>`
            : ''
        }
      </div>

      <!-- Main Table + Pagination -->
      <div class="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div class="overflow-x-auto">
          ${state.subTab === 'receipts' ? renderReceiptsTable() : renderCrossAuditTable(displayRows)}
        </div>
        ${
          state.subTab !== 'receipts' && filteredRows.length > PAGE_SIZE
            ? `<div class="p-3 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs font-bold text-slate-600">
                <span>عرض ${displayRows.length} من أصل ${filteredRows.length} سجل</span>
                <div class="flex items-center gap-2">
                  ${
                    !state.showAll
                      ? `<button id="btnAuditPrevPage" class="px-3 py-1 rounded-lg border border-slate-300 bg-white cursor-pointer disabled:opacity-40" ${state.page <= 1 ? 'disabled' : ''}>السابق</button>
                         <span class="font-mono">صفحة ${state.page} / ${totalPages}</span>
                         <button id="btnAuditNextPage" class="px-3 py-1 rounded-lg border border-slate-300 bg-white cursor-pointer disabled:opacity-40" ${state.page >= totalPages ? 'disabled' : ''}>التالي</button>`
                      : ''
                  }
                  <button id="btnAuditToggleAll" class="px-3 py-1 rounded-lg bg-slate-800 text-white cursor-pointer">
                    ${state.showAll ? 'تفعيل الترقيم (100/صفحة)' : `عرض الكل (${filteredRows.length})`}
                  </button>
                </div>
              </div>`
            : ''
        }
      </div>
    </div>`;

  bindEvents(container, displayRows);
}

function bindEvents(container: HTMLElement, displayRows: AuditRow[]): void {
  container.querySelectorAll<HTMLButtonElement>('[data-audit-sub]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.subTab = (btn.dataset.auditSub as typeof state.subTab) || 'orders';
      state.statusFilter = state.subTab === 'outflows' ? 'all' : 'issues';
      state.page = 1;
      state.showAll = false;
      draw(container);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-audit-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.statusFilter = btn.dataset.auditFilter || 'issues';
      state.page = 1;
      draw(container);
    });
  });

  container.querySelector<HTMLInputElement>('#chkHideResolved')?.addEventListener('change', (e) => {
    state.hideResolved = (e.target as HTMLInputElement).checked;
    state.page = 1;
    draw(container);
  });

  container.querySelector<HTMLInputElement>('#chkIncludeCash')?.addEventListener('change', (e) => {
    state.includeCash = (e.target as HTMLInputElement).checked;
    void renderAuditTab(container, true, false);
  });

  const sInp = container.querySelector<HTMLInputElement>('#auditSearchInput');
  sInp?.addEventListener('input', () => {
    state.search = sInp.value.trim();
    state.page = 1;
    draw(container);
    const next = container.querySelector<HTMLInputElement>('#auditSearchInput');
    if (next) {
      next.focus();
      next.setSelectionRange(next.value.length, next.value.length);
    }
  });

  container.querySelector('#btnAuditPrevPage')?.addEventListener('click', () => {
    if (state.page > 1) {
      state.page--;
      draw(container);
    }
  });
  container.querySelector('#btnAuditNextPage')?.addEventListener('click', () => {
    state.page++;
    draw(container);
  });
  container.querySelector('#btnAuditToggleAll')?.addEventListener('click', () => {
    state.showAll = !state.showAll;
    state.page = 1;
    draw(container);
  });

  container.querySelector('#btnRunAudit')?.addEventListener('click', () => {
    state.from = container.querySelector<HTMLInputElement>('#auditFromInput')?.value || '2026-11-01';
    state.to = container.querySelector<HTMLInputElement>('#auditToInput')?.value || '';
    void renderAuditTab(container, true, false);
  });

  container.querySelector('#btnFreshSyncAudit')?.addEventListener('click', () => {
    state.from = container.querySelector<HTMLInputElement>('#auditFromInput')?.value || '2026-11-01';
    state.to = container.querySelector<HTMLInputElement>('#auditToInput')?.value || '';
    void renderAuditTab(container, true, true);
  });

  container.querySelector('#btnSyncAuditStatuses')?.addEventListener('click', async () => {
    try {
      const res = await workerFetch<{ updatedCount: number }>('/api/audit/sync-statuses', {
        method: 'POST',
        body: JSON.stringify({ from: state.from, to: state.to }),
      });
      showToast(`تمت مزامنة حالة ${res.updatedCount} طلبية من الـ ERP ✅`, 'success');
      await renderAuditTab(container, true);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'فشلت المزامنة', 'error');
    }
  });

  container.querySelector('#btnExportAuditExcel')?.addEventListener('click', async () => {
    try {
      showToast('جاري تجهيز ملف تقرير التدقيق Excel...', 'info');
      await workerDownloadExcel('/api/audit/export-excel', `cross-audit-${state.from}.xlsx`, {
        from: state.from,
        to: state.to,
        includeCash: state.includeCash,
        onlyIssues: state.statusFilter === 'issues',
      });
      showToast('تم تحميل تقرير التدقيق Excel ✅', 'success');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'فشل تصدير Excel', 'error');
    }
  });

  container.querySelector('#btnSendAuditTelegram')?.addEventListener('click', async () => {
    try {
      const res = await workerFetch<{ sent: boolean; reason?: string }>('/api/audit/send-telegram-summary', {
        method: 'POST',
        body: JSON.stringify({ from: state.from, to: state.to, includeCash: state.includeCash }),
      });
      if (res.sent) showToast('تم إرسال ملخص رادار التدقيق إلى قناة Telegram ✅', 'success');
      else showToast(`تعذر الإرسال: ${res.reason || 'تحقق من إعدادات Telegram'}`, 'error');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'فشل الإرسال لـ Telegram', 'error');
    }
  });

  // Row Actions: View Raw Details Modal
  container.querySelectorAll<HTMLButtonElement>('[data-row-inspect]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.rowInspect);
      const r = displayRows[idx];
      if (!r) return;
      openModal(
        `تفاصيل المقارنة — ${r.customerName || '-'}`,
        `
          <div class="space-y-4 text-xs">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
                <div class="font-extrabold text-indigo-700">🤖 سجل البوت (واتساب)</div>
                <div>الكود: <b class="font-mono">${escapeHtml(r.botId || '-')}</b></div>
                <div>التاريخ: <b class="font-mono">${escapeHtml(r.botDate || '-')}</b></div>
                <div>المبلغ: <b class="font-mono text-emerald-700">${r.botAmount !== null && r.botAmount !== undefined ? formatMoney(Number(r.botAmount)) : '-'}</b></div>
                <div>الحالة / القناة: <b>${escapeHtml(r.botStatus || r.botChannel || '-')}</b></div>
              </div>
              <div class="p-3 rounded-xl bg-indigo-50/60 border border-indigo-200 space-y-1">
                <div class="font-extrabold text-slate-900">🏢 سجل Elharamain ERP</div>
                <div>المرجع: <b class="font-mono">${escapeHtml(r.erpSerial || r.erpId || '-')}</b></div>
                <div>التاريخ: <b class="font-mono">${escapeHtml(r.erpDate || '-')}</b></div>
                <div>المبلغ: <b class="font-mono text-indigo-700">${r.erpAmount !== null && r.erpAmount !== undefined ? formatMoney(Number(r.erpAmount)) : '-'}</b></div>
                <div>الحالة / الطريقة: <b>${escapeHtml(r.erpStatus || r.erpMethod || r.erpCategory || '-')}</b></div>
              </div>
            </div>
            <div class="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 font-bold">
              📌 ملاحظة التدقيق: ${escapeHtml(r.note || '-')}
            </div>
            ${
              r.botRawText
                ? `<div class="p-3 rounded-xl bg-slate-900 text-slate-100">
                    <div class="text-[11px] text-emerald-400 font-bold mb-1">📩 نص رسالة الواتساب الأصلية:</div>
                    <pre class="whitespace-pre-wrap font-sans text-xs leading-relaxed">${escapeHtml(r.botRawText)}</pre>
                  </div>`
                : ''
            }
          </div>`
      );
    });
  });

  // Row Action: Pull ERP amount into Bot order (1-click closed-loop repair!)
  container.querySelectorAll<HTMLButtonElement>('[data-apply-erp-order]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.applyErpOrder);
      const r = displayRows[idx];
      if (!r || !r.botId || !r.erpAmount) return;
      if (!confirm(`تحديث مبلغ الطلبية ${r.botId} في البوت إلى ${r.erpAmount} ج.م (من فاتورة ERP ${r.erpSerial})؟`)) return;
      try {
        await workerFetch('/api/audit/apply-order-amount', {
          method: 'POST',
          body: JSON.stringify({ botOrderId: r.botId, erpAmount: r.erpAmount, erpStatus: r.erpStatus }),
        });
        showToast(`تم سحب مبلغ ${r.erpAmount} ج.م وتحديث الطلبية ${r.botId} ✅`, 'success');
        await renderAuditTab(container, true);
      } catch (e) {
        showToast(e instanceof Error ? e.message : 'فشل التحديث', 'error');
      }
    });
  });

  // Row Action: Mark "لاغي" order as cancelled in Bot
  container.querySelectorAll<HTMLButtonElement>('[data-cancel-bot-order]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.cancelBotOrder);
      const r = displayRows[idx];
      if (!r || !r.botId) return;
      if (!confirm(`تغيير حالة الطلبية ${r.botId} (${r.customerName}) إلى "ملغي"؟`)) return;
      try {
        await workerFetch('/api/audit/cancel-order', {
          method: 'POST',
          body: JSON.stringify({ botOrderId: r.botId }),
        });
        showToast(`تم إلغاء الطلبية ${r.botId} بنجاح ✅`, 'success');
        await renderAuditTab(container, true);
      } catch (e) {
        showToast(e instanceof Error ? e.message : 'فشل الإلغاء', 'error');
      }
    });
  });

  // Row Action: Learn Customer Alias (suggested_match -> permanent match!)
  container.querySelectorAll<HTMLButtonElement>('[data-save-alias]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.saveAlias);
      const r = displayRows[idx];
      if (!r || !r.botCustomerRaw || !r.erpCustomerName) return;
      if (!confirm(`حفظ "${r.botCustomerRaw}" كاسم مستعار دائم للعميل "${r.erpCustomerName}" في الـ ERP؟`)) return;
      try {
        await workerFetch('/api/audit/aliases', {
          method: 'POST',
          body: JSON.stringify({
            botName: r.botCustomerRaw,
            erpName: r.erpCustomerName,
            erpId: r.erpCustomerId || null,
          }),
        });
        showToast(`تم تعليم البوت ربط "${r.botCustomerRaw}" ← "${r.erpCustomerName}" دائماً ✅`, 'success');
        await renderAuditTab(container, true);
      } catch (e) {
        showToast(e instanceof Error ? e.message : 'فشل حفظ الاسم المستعار', 'error');
      }
    });
  });

  // Row Action: Add sub-customer directly to a Distributor (existing or new!)
  container.querySelectorAll<HTMLButtonElement>('[data-add-to-dist]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.addToDist);
      const r = displayRows[idx];
      if (!r || !r.botCustomerRaw || !r.erpCustomerName) return;
      if (!confirm(`ضمّ العميل "${r.botCustomerRaw}" كعميل فرعي تابع للموزع "${r.erpCustomerName}" (في التدقيق والتسوية الشهرية)؟`)) return;
      try {
        await workerFetch('/api/distributors/upsert', {
          method: 'POST',
          body: JSON.stringify({
            distributor: r.erpCustomerName,
            subCustomers: [r.botCustomerRaw],
          }),
        });
        showToast(`تم ضمّ "${r.botCustomerRaw}" إلى الموزع "${r.erpCustomerName}" بنجاح ✅`, 'success');
        await renderAuditTab(container, true);
      } catch (e) {
        showToast(e instanceof Error ? e.message : 'فشل الحفظ', 'error');
      }
    });
  });

  // Auto-Discovery Banner: Approve all suggested sub-customers for a Distributor
  container.querySelectorAll<HTMLButtonElement>('[data-approve-dist]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const sIdx = Number(btn.dataset.approveDist);
      const sug = state.report?.distributorSuggestions?.[sIdx];
      if (!sug) return;
      const names = sug.suggestedSubCustomers.map((s) => s.botName);
      if (!confirm(`اعتماد "${sug.erpCustomerName}" كموزع وضمّ (${names.join('، ')}) كعملاء فرعيين له؟`)) return;
      try {
        await workerFetch('/api/distributors/upsert', {
          method: 'POST',
          body: JSON.stringify({ distributor: sug.erpCustomerName, subCustomers: names }),
        });
        showToast(`تم اعتماد الموزع "${sug.erpCustomerName}" وضمّ ${names.length} عميل فرعي ✅`, 'success');
        await renderAuditTab(container, true);
      } catch (e) {
        showToast(e instanceof Error ? e.message : 'فشل الاعتماد', 'error');
      }
    });
  });

  // Auto-Discovery Banner: Approve a single sub-customer pill
  container.querySelectorAll<HTMLButtonElement>('[data-approve-one-sub]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [sIdxStr, subIdxStr] = (btn.dataset.approveOneSub || '').split(':');
      const sug = state.report?.distributorSuggestions?.[Number(sIdxStr)];
      const sub = sug?.suggestedSubCustomers?.[Number(subIdxStr)];
      if (!sug || !sub) return;
      if (!confirm(`ضمّ "${sub.botName}" كعميل فرعي تحت الموزع "${sug.erpCustomerName}"؟`)) return;
      try {
        await workerFetch('/api/distributors/upsert', {
          method: 'POST',
          body: JSON.stringify({ distributor: sug.erpCustomerName, subCustomers: [sub.botName] }),
        });
        showToast(`تم ضمّ "${sub.botName}" للموزع "${sug.erpCustomerName}" ✅`, 'success');
        await renderAuditTab(container, true);
      } catch (e) {
        showToast(e instanceof Error ? e.message : 'فشل الضمّ', 'error');
      }
    });
  });

  // Row Action: Resolve / Reopen audit finding
  container.querySelectorAll<HTMLButtonElement>('[data-toggle-resolve]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.toggleResolve);
      const r = displayRows[idx];
      if (!r || !r.auditKey) return;
      try {
        if (r.isResolved) {
          await workerFetch(`/api/audit/resolve?auditKey=${encodeURIComponent(r.auditKey)}`, { method: 'DELETE' });
          showToast('تمت إعادة فتح الملاحظة', 'info');
        } else {
          const note = prompt('ملاحظة الإغلاق (اختياري):', 'تمت المراجعة والتحقق') ?? '';
          if (note === null) return;
          await workerFetch('/api/audit/resolve', {
            method: 'POST',
            body: JSON.stringify({ auditKey: r.auditKey, note: note.trim() || 'تمت المراجعة والتحقق' }),
          });
          showToast('تم إغلاق الملاحظة بنجاح ✅', 'success');
        }
        await renderAuditTab(container, true);
      } catch (e) {
        showToast(e instanceof Error ? e.message : 'فشل تحديث حالة الملاحظة', 'error');
      }
    });
  });

  // Receipt Vision events
  container.querySelector<HTMLInputElement>('#visionUploadInput')?.addEventListener('change', (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        showToast('جاري تحليل الإيصال عبر Gemini Vision...', 'info');
        await workerFetch('/api/receipt-audits/analyze-upload', {
          method: 'POST',
          body: JSON.stringify({ imageBase64: reader.result, mimeType: file.type || 'image/jpeg' }),
        });
        showToast('تم فحص الإيصال وحفظه في Supabase Storage ✅', 'success');
        await loadReceiptAuditsData();
        draw(container);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'تعذر فحص الإيصال', 'error');
      }
    };
    reader.readAsDataURL(file);
  });

  container.querySelectorAll<HTMLButtonElement>('[data-open-receipt]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.openReceipt!;
      try {
        const res = await workerFetch<{ url: string }>(`/api/receipt-audits/${encodeURIComponent(id)}/signed-url`);
        window.open(res.url, '_blank', 'noopener,noreferrer');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'تعذر فتح الإيصال', 'error');
      }
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-apply-receipt]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.applyReceipt!;
      if (!confirm('هل تريد اعتماد مبلغ الإيصال وتحديث السجل المرتبط به في قاعدة البيانات؟')) return;
      try {
        const res = await workerFetch<{ appliedAmount: number; updatedRecordId: string }>(
          `/api/receipt-audits/${encodeURIComponent(id)}/apply`,
          { method: 'POST' }
        );
        showToast(`تم تحديث السجل ${res.updatedRecordId} إلى ${res.appliedAmount} ج.م ✅`, 'success');
        await loadReceiptAuditsData();
        draw(container);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'تعذر اعتماد المبلغ', 'error');
      }
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-resolve-receipt]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.resolveReceipt!;
      await getSupabase().from('bot_receipt_audits').update({ resolved: true, resolved_note: 'تمت المراجعة' }).eq('id', id);
      showToast('تم إغلاق تنبيه الإيصال ✅', 'success');
      await loadReceiptAuditsData();
      draw(container);
    });
  });
}

function renderCrossAuditTable(rows: AuditRow[]): string {
  const statusBadge: Record<string, string> = {
    matched: '<span class="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-bold">✅ مطابق</span>',
    suggested_match: '<span class="px-2 py-0.5 rounded bg-indigo-100 text-indigo-800 font-bold">🔗 تطابق مقترح</span>',
    missing_bot_amount: '<span class="px-2 py-0.5 rounded bg-orange-100 text-orange-800 font-bold">⚠️ ناقص مبلغ البوت</span>',
    amount_mismatch: '<span class="px-2 py-0.5 rounded bg-rose-100 text-rose-800 font-bold">💰 فرق مبلغ</span>',
    status_mismatch: '<span class="px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-bold">🔄 فرق حالة</span>',
    channel_mismatch: '<span class="px-2 py-0.5 rounded bg-purple-100 text-purple-800 font-bold">🏦 فرق قناة دفع</span>',
    cancelled_unmarked: '<span class="px-2 py-0.5 rounded bg-slate-200 text-slate-800 font-bold">🚫 لاغي غير مُعلّم</span>',
    missing_in_erp: '<span class="px-2 py-0.5 rounded bg-red-100 text-red-800 font-bold">❌ ناقص بالـ ERP</span>',
    missing_in_bot: '<span class="px-2 py-0.5 rounded bg-blue-100 text-blue-800 font-bold">ℹ️ ناقص بالبوت</span>',
  };

  return `
    <table class="w-full text-right text-xs">
      <thead class="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
        <tr>
          <th class="p-3">الحالة</th>
          <th class="p-3">التاريخ</th>
          <th class="p-3">${state.subTab === 'outflows' ? 'المستفيد / البيان' : 'العميل'}</th>
          <th class="p-3">البوت</th>
          <th class="p-3">الـ ERP</th>
          <th class="p-3">الفرق</th>
          <th class="p-3">ملاحظة التدقيق</th>
          <th class="p-3 text-center">إجراءات</th>
        </tr>
      </thead>
      <tbody class="divide-y divide-slate-100">
        ${
          rows.length === 0
            ? '<tr><td colspan="8" class="p-8 text-center text-slate-400 font-bold">🎉 لا توجد فروقات أو نتائج مطابقة للفلتر الحالي</td></tr>'
            : rows
                .map((r, idx) => {
                  const st = String(r.auditStatus || '');
                  const canApplyAmount =
                    state.subTab === 'orders' &&
                    (st === 'missing_bot_amount' || st === 'amount_mismatch') &&
                    r.botId &&
                    r.botId !== '-' &&
                    Number(r.erpAmount || 0) > 0;
                  const canCancel = state.subTab === 'orders' && st === 'cancelled_unmarked' && r.botId && r.botId !== '-';
                  const canSaveAlias = st === 'suggested_match' && Boolean(r.botCustomerRaw && r.erpCustomerName);
                  return `
              <tr class="hover:bg-slate-50/80 ${r.isResolved ? 'opacity-55 bg-slate-50/40' : ''}">
                <td class="p-3 whitespace-nowrap">
                  ${statusBadge[st] || escapeHtml(st)}
                  ${r.isResolved ? '<div class="text-[10px] text-emerald-700 font-bold mt-0.5">✓ تمت المراجعة</div>' : ''}
                </td>
                <td class="p-3 font-mono whitespace-nowrap">${escapeHtml(r.ymd)}</td>
                <td class="p-3 font-bold">
                  <div>${escapeHtml(r.customerName)}</div>
                  <div class="text-[10px] font-mono text-slate-400">${escapeHtml(r.botId !== '-' ? r.botId : r.erpSerial || r.erpId || '')}</div>
                </td>
                <td class="p-3 font-mono whitespace-nowrap">
                  <div>${r.botAmount !== null && r.botAmount !== undefined ? formatMoney(Number(r.botAmount)) : '-'}</div>
                  ${r.botChannel ? `<div class="text-[10px] font-sans text-slate-400">${escapeHtml(r.botChannel)}</div>` : ''}
                </td>
                <td class="p-3 font-mono whitespace-nowrap">
                  <div>${r.erpAmount !== null && r.erpAmount !== undefined ? formatMoney(Number(r.erpAmount)) : '-'}</div>
                  ${r.erpMethod || r.erpCategory ? `<div class="text-[10px] font-sans text-slate-400">${escapeHtml(r.erpMethod || r.erpCategory)}</div>` : ''}
                </td>
                <td class="p-3 font-mono font-bold whitespace-nowrap ${Math.abs(Number(r.diff || 0)) > 10 ? 'text-rose-600' : 'text-emerald-700'}">${formatMoney(Number(r.diff || 0))}</td>
                <td class="p-3 text-slate-600 max-w-xs leading-relaxed">${escapeHtml(r.note)}</td>
                <td class="p-3 text-center whitespace-nowrap">
                  <div class="flex flex-wrap items-center justify-center gap-1">
                    <button data-row-inspect="${idx}" class="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold cursor-pointer" title="عرض التفاصيل ونص الرسالة">👁️</button>
                    ${canApplyAmount ? `<button data-apply-erp-order="${idx}" class="px-2 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-bold cursor-pointer" title="سحب المبلغ من ERP وتحديث البوت">⚡ سحب المبلغ</button>` : ''}
                    ${canCancel ? `<button data-cancel-bot-order="${idx}" class="px-2 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-bold cursor-pointer" title="تغيير حالة الطلبية إلى ملغي">🚫 إلغاء</button>` : ''}
                    ${canSaveAlias ? `<button data-add-to-dist="${idx}" class="px-2 py-1 rounded-lg ${r.erpIsKnownDistributor ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-teal-600 hover:bg-teal-700'} text-white font-bold cursor-pointer" title="ضمّ كعميل فرعي تابع للموزع ${escapeHtml(r.erpCustomerName || '')}">🏢 ${r.erpIsKnownDistributor ? 'ضمّ للموزع' : 'كموزع'}</button>` : ''}
                    ${canSaveAlias ? `<button data-save-alias="${idx}" class="px-2 py-1 rounded-lg bg-violet-600 hover:bg-violet-700 text-white font-bold cursor-pointer" title="حفظ كاسم مستعار لنفس العميل">🔗 اسم مستعار</button>` : ''}
                    ${
                      st !== 'matched'
                        ? `<button data-toggle-resolve="${idx}" class="px-2 py-1 rounded-lg ${r.isResolved ? 'bg-amber-100 text-amber-800' : 'bg-emerald-600 hover:bg-emerald-700 text-white'} font-bold cursor-pointer" title="${r.isResolved ? 'إعادة فتح الملاحظة' : 'تمت المراجعة والإغلاق'}">${r.isResolved ? '↩️' : '✓'}</button>`
                        : ''
                    }
                  </div>
                </td>
              </tr>`;
                })
                .join('')
        }
      </tbody>
    </table>`;
}

function renderReceiptsTable(): string {
  const badges: Record<string, string> = {
    matched: '<span class="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-bold">✅ مطابق</span>',
    mismatch: '<span class="px-2 py-0.5 rounded bg-rose-100 text-rose-800 font-bold">⚠️ خطأ بيانات</span>',
    duplicate: '<span class="px-2 py-0.5 rounded bg-red-100 text-red-900 font-bold">🔁 مكرر</span>',
    bare_extracted: '<span class="px-2 py-0.5 rounded bg-amber-100 text-amber-900 font-bold">📷 بدون نص</span>',
    not_receipt: '<span class="px-2 py-0.5 rounded bg-slate-100 text-slate-500 font-bold">غير مالي</span>',
  };

  return `
    <table class="w-full text-right text-xs">
      <thead class="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
        <tr>
          <th class="p-3">الحالة</th>
          <th class="p-3">المرسل والتاريخ</th>
          <th class="p-3">بيانات الموظف</th>
          <th class="p-3">قراءة Gemini Vision</th>
          <th class="p-3">الرقم المرجعي</th>
          <th class="p-3">الملاحظات</th>
          <th class="p-3 text-center">إجراءات</th>
        </tr>
      </thead>
      <tbody class="divide-y divide-slate-100">
        ${
          state.receiptAudits.length === 0
            ? '<tr><td colspan="7" class="p-8 text-center text-slate-400 font-bold">لا توجد إيصالات مفحوصة بعد</td></tr>'
            : state.receiptAudits
                .map(
                  (a) => `
              <tr class="hover:bg-slate-50/80 ${a.resolved ? 'opacity-60' : ''}">
                <td class="p-3 whitespace-nowrap">${badges[a.audit_status] || escapeHtml(a.audit_status)}</td>
                <td class="p-3">
                  <div class="font-bold">${escapeHtml(a.sender_name || '-')}</div>
                  <div class="text-[11px] font-mono text-slate-500">${escapeHtml(a.date)} ${escapeHtml(a.time)}</div>
                </td>
                <td class="p-3">
                  ${a.text_data?.amount ? `<div class="font-bold font-mono">${formatMoney(a.text_data.amount)}</div><div class="text-[11px] text-slate-500">${escapeHtml(a.text_data.method || '')}</div>` : '<span class="text-slate-400">-</span>'}
                </td>
                <td class="p-3">
                  <div class="font-extrabold font-mono text-indigo-700">${formatMoney(a.vision?.amount || 0)}</div>
                  <div class="text-[11px] text-slate-600">${escapeHtml(a.vision?.detectedMethod || '-')} • ${escapeHtml(a.vision?.detectedChannel || '-')}</div>
                </td>
                <td class="p-3 font-mono text-[11px]">${escapeHtml(a.reference_number || '-')}</td>
                <td class="p-3 max-w-xs">${(a.issues || []).map((i) => `<div class="text-rose-600">• ${escapeHtml(i)}</div>`).join('') || '<span class="text-emerald-600 font-bold">متطابق</span>'}</td>
                <td class="p-3 text-center whitespace-nowrap space-x-1 space-x-reverse">
                  ${a.storage_path ? `<button data-open-receipt="${escapeHtml(a.id)}" class="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 font-bold cursor-pointer">🖼️ عرض</button>` : ''}
                  ${!a.resolved && a.audit_status === 'mismatch' && a.linked_record_id && (a.vision?.amount || 0) > 0 ? `<button data-apply-receipt="${escapeHtml(a.id)}" class="px-2 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-bold cursor-pointer">⚡ اعتماد المبلغ</button>` : ''}
                  ${!a.resolved && a.audit_status !== 'matched' ? `<button data-resolve-receipt="${escapeHtml(a.id)}" class="px-2 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold cursor-pointer">✓ إغلاق</button>` : ''}
                </td>
              </tr>`
                )
                .join('')
        }
      </tbody>
    </table>`;
}
