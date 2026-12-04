export function escapeHtml(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatMoney(amount: number | string | null | undefined): string {
  const num = Number(amount) || 0;
  return `${num.toLocaleString('en-US', { maximumFractionDigits: 2 })} ج.م`;
}

export function formatCompactNumber(amount: number): string {
  if (Math.abs(amount) >= 1_000_000) return `${(amount / 1_000_000).toFixed(2)}M`;
  if (Math.abs(amount) >= 1_000) return `${(amount / 1_000).toFixed(1)}K`;
  return String(Math.round(amount));
}

export function showToast(message: string, variant: 'success' | 'error' | 'info' = 'info'): void {
  const container = document.getElementById('toastContainer');
  if (!container) return;
  const styles = {
    success: 'bg-emerald-700 text-white border-emerald-500',
    error: 'bg-rose-700 text-white border-rose-500',
    info: 'bg-slate-800 text-white border-slate-600',
  };
  const icons = {
    success: 'fa-circle-check',
    error: 'fa-circle-exclamation',
    info: 'fa-circle-info',
  };
  const el = document.createElement('div');
  el.className = `px-4 py-3 rounded-2xl shadow-xl border text-xs font-bold flex items-center gap-2.5 animate-fade-in ${styles[variant]}`;
  el.innerHTML = `<i class="fa-solid ${icons[variant]} text-sm"></i><span>${escapeHtml(message)}</span>`;
  container.appendChild(el);
  setTimeout(() => {
    el.classList.add('opacity-0', 'transition-opacity', 'duration-300');
    setTimeout(() => el.remove(), 300);
  }, 3600);
}

export function toCairoYmd(dateInput?: string | Date | number | null): string {
  if (!dateInput) return '';
  if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())) return dateInput.trim();
  const d = new Date(dateInput);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function currentMonthYm(): string {
  return toCairoYmd(new Date()).slice(0, 7);
}

export type DatePreset = 'all' | 'today' | 'yesterday' | '7d' | 'month';

export function matchesDatePreset(ts: string | null | undefined, preset: DatePreset, customFrom = '', customTo = ''): boolean {
  const ymd = toCairoYmd(ts);
  if (!ymd) return preset === 'all' && !customFrom && !customTo;
  if (customFrom && ymd < customFrom) return false;
  if (customTo && ymd > customTo) return false;
  if (preset === 'all') return true;

  const today = toCairoYmd(new Date());
  if (preset === 'today') return ymd === today;
  if (preset === 'month') return ymd.slice(0, 7) === today.slice(0, 7);

  const todayMs = new Date(`${today}T00:00:00Z`).getTime();
  const itemMs = new Date(`${ymd}T00:00:00Z`).getTime();
  const diffDays = Math.round((todayMs - itemMs) / (24 * 60 * 60 * 1000));
  if (preset === 'yesterday') return diffDays === 1;
  if (preset === '7d') return diffDays >= 0 && diffDays <= 6;
  return true;
}

export function whatsappUrl(phone: string, text = ''): string {
  const digits = (phone || '').replace(/\D/g, '');
  if (!digits) return '';
  const intl = digits.startsWith('0') ? `2${digits}` : digits;
  const q = text ? `?text=${encodeURIComponent(text)}` : '';
  return `https://wa.me/${intl}${q}`;
}

export function copyToClipboard(text: string, label = 'تم النسخ للحافظة'): void {
  navigator.clipboard
    .writeText(text)
    .then(() => showToast(label, 'success'))
    .catch(() => showToast('تعذر النسخ', 'error'));
}

export function openModal(title: string, bodyHtml: string, maxWidthClass = 'max-w-2xl'): HTMLElement {
  const root = document.getElementById('modalRoot')!;
  root.innerHTML = `
    <div id="activeModalBackdrop" class="fixed inset-0 z-[60] bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in">
      <div class="bg-white w-full ${maxWidthClass} rounded-3xl shadow-2xl border border-slate-200 overflow-hidden max-h-[90vh] flex flex-col">
        <div class="px-5 py-4 border-b border-slate-200 flex items-center justify-between bg-slate-50">
          <h3 class="font-extrabold text-sm text-slate-900">${escapeHtml(title)}</h3>
          <button id="activeModalCloseBtn" type="button" class="w-8 h-8 rounded-xl bg-slate-200/70 hover:bg-rose-100 hover:text-rose-700 text-slate-600 flex items-center justify-center cursor-pointer transition">
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>
        <div id="activeModalBody" class="p-5 overflow-y-auto space-y-4 text-xs">${bodyHtml}</div>
      </div>
    </div>`;

  const close = () => closeModal();
  root.querySelector('#activeModalCloseBtn')?.addEventListener('click', close);
  root.querySelector('#activeModalBackdrop')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) close();
  });
  return root.querySelector<HTMLElement>('#activeModalBody')!;
}

export function closeModal(): void {
  const root = document.getElementById('modalRoot');
  if (root) root.innerHTML = '';
}

export function downloadCsv(filename: string, headers: string[], rows: Array<Array<string | number>>): void {
  const csvCell = (val: string | number) => `"${String(val ?? '').replace(/"/g, '""')}"`;
  const lines = [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))];
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
