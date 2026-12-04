import { getSupabase } from '../lib/supabase';
import { escapeHtml, formatMoney, showToast } from '../lib/utils';
import { workerFetch } from '../lib/workerApi';
import { ReceiptAuditRecord } from '../types';

interface AuditReport {
  range: { from: string; to: string };
  summary: {
    orders: Record<string, number>;
    transfers: Record<string, number>;
    wallet: {
      openingBalance: number;
      botOfficeIn: number;
      botOfficeOut: number;
      botWalletBalance: number;
      erpLatestWalletBal: number | null;
      walletVariance?: number | null;
      botFactoryTotal: number;
      erpFactoryTotal: number;
    };
  };
  ordersAudit: Array<Record<string, unknown>>;
  transfersAudit: Array<Record<string, unknown>>;
}

const state = {
  subTab: 'orders' as 'orders' | 'transfers' | 'receipts',
  statusFilter: 'all',
  search: '',
  from: '2026-11-01',
  to: '',
  report: null as AuditReport | null,
  receiptAudits: [] as ReceiptAuditRecord[],
  loading: false,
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

export async function renderAuditTab(container: HTMLElement, reload = false): Promise<void> {
  if (reload || !state.report) {
    state.loading = true;
    state.error = '';
    draw(container);
    try {
      await loadReceiptAuditsData();
      state.report = await workerFetch<AuditReport>(
        `/api/audit?from=${encodeURIComponent(state.from)}&to=${encodeURIComponent(state.to)}`
      );
    } catch (e) {
      state.error = e instanceof Error ? e.message : 'تعذر تشغيل رادار التدقيق';
    } finally {
      state.loading = false;
    }
  }
  draw(container);
}

function draw(container: HTMLElement): void {
  const w = state.report?.summary?.wallet;
  const rawRows = state.subTab === 'orders' ? state.report?.ordersAudit || [] : state.report?.transfersAudit || [];
  const rows = rawRows.filter((r) => {
    const st = String(r.auditStatus || '');
    if (state.statusFilter === 'issues' && st === 'matched') return false;
    if (state.statusFilter !== 'all' && state.statusFilter !== 'issues' && st !== state.statusFilter) return false;
    if (state.search) {
      const q = state.search.toLowerCase();
      const hay = `${r.customerName || ''} ${r.botId || ''} ${r.erpSerial || ''} ${r.note || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  container.innerHTML = `
    <div class="space-y-5 animate-fade-in">
      <div class="bg-white rounded-2xl p-5 border border-slate-200 shadow-sm flex flex-wrap justify-between items-center gap-3">
        <div>
          <h2 class="font-extrabold text-slate-900 text-base">🛡️ رادار التدقيق العابر + تدقيق الإيصالات بـ Gemini Vision</h2>
          <p class="text-xs text-slate-500">مطابقة آلية بين البوت والـ ERP + فحص صور وPDF الإيصالات سحابياً مع تنبيه Telegram فوري</p>
        </div>
        <div class="flex flex-wrap items-center gap-2 text-xs">
          <input id="auditFromInput" type="date" value="${escapeHtml(state.from)}" class="px-2.5 py-1.5 rounded-xl border border-slate-300 font-mono" />
          <input id="auditToInput" type="date" value="${escapeHtml(state.to)}" class="px-2.5 py-1.5 rounded-xl border border-slate-300 font-mono" />
          <button id="btnRunAudit" class="px-3.5 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-700 text-white font-bold cursor-pointer">
            <i class="fa-solid fa-magnifying-glass-chart"></i> تشغيل الفحص
          </button>
          <button id="btnSyncAuditStatuses" class="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold cursor-pointer">
            <i class="fa-solid fa-arrows-rotate"></i> مزامنة حالات الطلبيات
          </button>
        </div>
      </div>

      ${state.error ? `<div class="p-4 rounded-2xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold">❌ ${escapeHtml(state.error)}</div>` : ''}

      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">رصيد محفظة المكتب (البوت)</p>
          <p class="text-xl font-black text-emerald-700 mt-1 font-mono">${formatMoney(w?.botWalletBalance)}</p>
          <p class="text-[11px] text-slate-400">افتتاحي: ${formatMoney(w?.openingBalance)}</p>
        </div>
        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">رصيد المحفظة الرسمي بالـ ERP</p>
          <p class="text-xl font-black text-indigo-700 mt-1 font-mono">${w?.erpLatestWalletBal !== null && w?.erpLatestWalletBal !== undefined ? formatMoney(w.erpLatestWalletBal) : '-'}</p>
          ${
            w?.walletVariance !== null && w?.walletVariance !== undefined
              ? Math.abs(w.walletVariance) < 0.01
                ? '<p class="text-[11px] font-bold text-emerald-600 mt-0.5">✅ متطابق 100% مع البوت</p>'
                : `<p class="text-[11px] font-bold text-rose-600 mt-0.5">⚠️ فرق: ${formatMoney(w.walletVariance)}</p>`
              : ''
          }
        </div>
        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">تحويلات المصنع (البوت / ERP)</p>
          <p class="text-sm font-black text-slate-900 mt-1 font-mono">${formatMoney(w?.botFactoryTotal)} / ${formatMoney(w?.erpFactoryTotal)}</p>
        </div>
        <div class="kpi-card bg-white p-4 rounded-2xl border border-slate-200 shadow-sm">
          <p class="text-xs font-bold text-slate-500">إيصالات مفحوصة بـ Vision</p>
          <p class="text-xl font-black text-violet-700 mt-1 font-mono">${state.receiptAudits.length}</p>
        </div>
      </div>

      <div class="bg-white p-3.5 rounded-2xl border border-slate-200 shadow-sm space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap gap-2 text-xs font-bold">
            <button data-audit-sub="orders" class="px-3.5 py-2 rounded-xl cursor-pointer ${state.subTab === 'orders' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700'}">تدقيق الطلبيات vs ERP</button>
            <button data-audit-sub="transfers" class="px-3.5 py-2 rounded-xl cursor-pointer ${state.subTab === 'transfers' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700'}">تدقيق التحويلات vs ERP</button>
            <button data-audit-sub="receipts" class="px-3.5 py-2 rounded-xl cursor-pointer ${state.subTab === 'receipts' ? 'bg-violet-700 text-white' : 'bg-violet-50 text-violet-800'}">👁️ تدقيق الإيصالات (Gemini Vision)</button>
          </div>
          ${
            state.subTab === 'receipts'
              ? `<label class="px-3 py-1.5 rounded-xl bg-violet-600 hover:bg-violet-700 text-white text-xs font-bold cursor-pointer">
                  <i class="fa-solid fa-upload"></i> اختبار فحص صورة/PDF
                  <input id="visionUploadInput" type="file" accept="image/*,application/pdf" class="hidden" />
                </label>`
              : `<input id="auditSearchInput" type="text" value="${escapeHtml(state.search)}" placeholder="بحث بالعميل أو رقم الفاتورة..." class="px-3 py-1.5 rounded-xl border border-slate-300 text-xs w-56" />`
          }
        </div>

        ${
          state.subTab !== 'receipts'
            ? `<div class="flex flex-wrap gap-1.5 text-xs font-bold pt-2 border-t border-slate-100">
                ${[
                  ['all', 'الكل'],
                  ['issues', '⚠️ المشاكل والفروقات فقط'],
                  ['matched', '✅ مطابق'],
                  ['amount_mismatch', '💰 فرق مبلغ'],
                  ['missing_in_erp', '❌ ناقص بالـ ERP'],
                  ['missing_in_bot', 'ℹ️ ناقص بالبوت'],
                ]
                  .map(
                    ([k, lbl]) => `
                  <button data-audit-filter="${k}" class="px-2.5 py-1 rounded-lg border cursor-pointer ${
                      state.statusFilter === k ? 'bg-cyan-700 text-white border-cyan-700' : 'bg-slate-50 text-slate-600 border-slate-200'
                    }">${lbl}</button>`
                  )
                  .join('')}
              </div>`
            : ''
        }
      </div>

      <div class="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div class="overflow-x-auto">
          ${state.subTab === 'receipts' ? renderReceiptsTable() : renderCrossAuditTable(rows)}
        </div>
      </div>
    </div>`;

  container.querySelectorAll<HTMLButtonElement>('[data-audit-sub]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.subTab = (btn.dataset.auditSub as typeof state.subTab) || 'orders';
      state.statusFilter = 'all';
      draw(container);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-audit-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.statusFilter = btn.dataset.auditFilter || 'all';
      draw(container);
    });
  });

  const sInp = container.querySelector<HTMLInputElement>('#auditSearchInput');
  sInp?.addEventListener('input', () => {
    state.search = sInp.value.trim();
    draw(container);
    const next = container.querySelector<HTMLInputElement>('#auditSearchInput');
    if (next) {
      next.focus();
      next.setSelectionRange(next.value.length, next.value.length);
    }
  });

  container.querySelector('#btnRunAudit')?.addEventListener('click', () => {
    state.from = container.querySelector<HTMLInputElement>('#auditFromInput')?.value || '2026-11-01';
    state.to = container.querySelector<HTMLInputElement>('#auditToInput')?.value || '';
    void renderAuditTab(container, true);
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

function renderCrossAuditTable(rows: Array<Record<string, unknown>>): string {
  const statusBadge: Record<string, string> = {
    matched: '<span class="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-bold">✅ مطابق</span>',
    amount_mismatch: '<span class="px-2 py-0.5 rounded bg-rose-100 text-rose-800 font-bold">⚠️ فرق مبلغ</span>',
    status_mismatch: '<span class="px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-bold">🔄 فرق حالة</span>',
    missing_in_erp: '<span class="px-2 py-0.5 rounded bg-red-100 text-red-800 font-bold">❌ غير مسجل بالـ ERP</span>',
    missing_in_bot: '<span class="px-2 py-0.5 rounded bg-blue-100 text-blue-800 font-bold">ℹ️ غير مرصود بالبوت</span>',
  };

  return `
    <table class="w-full text-right text-xs">
      <thead class="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
        <tr>
          <th class="p-3">الحالة</th>
          <th class="p-3">التاريخ</th>
          <th class="p-3">العميل</th>
          <th class="p-3">البوت</th>
          <th class="p-3">الـ ERP</th>
          <th class="p-3">الفرق</th>
          <th class="p-3">ملاحظة التدقيق</th>
        </tr>
      </thead>
      <tbody class="divide-y divide-slate-100">
        ${
          rows.length === 0
            ? '<tr><td colspan="7" class="p-8 text-center text-slate-400 font-bold">لا توجد نتائج مطابقة للفلتر</td></tr>'
            : rows
                .slice(0, 300)
                .map(
                  (r) => `
              <tr class="hover:bg-slate-50/80">
                <td class="p-3 whitespace-nowrap">${statusBadge[String(r.auditStatus)] || escapeHtml(r.auditStatus)}</td>
                <td class="p-3 font-mono">${escapeHtml(r.ymd)}</td>
                <td class="p-3 font-bold">${escapeHtml(r.customerName)}</td>
                <td class="p-3 font-mono">${r.botAmount !== null && r.botAmount !== undefined ? formatMoney(Number(r.botAmount)) : '-'}</td>
                <td class="p-3 font-mono">${r.erpAmount !== null && r.erpAmount !== undefined ? formatMoney(Number(r.erpAmount)) : '-'}</td>
                <td class="p-3 font-mono font-bold ${Number(r.diff) !== 0 ? 'text-rose-600' : 'text-emerald-700'}">${formatMoney(Number(r.diff || 0))}</td>
                <td class="p-3 text-slate-600">${escapeHtml(r.note)}</td>
              </tr>`
                )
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
