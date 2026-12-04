import './style.css';
import { getSupabase, isDashboardConfigured } from './lib/supabase';
import { closeModal, escapeHtml, formatMoney, openModal, showToast } from './lib/utils';
import { isWorkerConfigured, workerFetch } from './lib/workerApi';
import { getReceiptAuditsCache, loadReceiptAuditsData, renderAuditTab } from './pages/audit';
import { renderLoginPage } from './pages/login';
import { getOrdersCache, loadOrdersData, renderOrdersTab, setOrdersSearch } from './pages/orders';
import { getOutflowsCache, loadOutflowsData, renderOutflowsTab } from './pages/outflows';
import { renderOverviewTab } from './pages/overview';
import { renderReconciliationTab } from './pages/reconciliation';
import { renderSettingsTab } from './pages/settings';
import { getTransfersCache, loadTransfersData, renderTransfersTab, setTransfersSearch } from './pages/transfers';
import { BotSettingsRecord, BotStatusResponse } from './types';

type TabKey = 'overview' | 'orders' | 'transfers' | 'outflows' | 'reconciliation' | 'audit' | 'settings';

let activeTab: TabKey = 'overview';
let latestBotStatus: BotStatusResponse | null = null;
let cachedSettings: BotSettingsRecord | null = null;
let realtimeStarted = false;
let deferredInstallPrompt: { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> } | null = null;

// Register minimal Service Worker so Chrome/Edge allows pinning directly to Windows Taskbar
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e as unknown as typeof deferredInstallPrompt;
  const installBtn = document.getElementById('btnInstallPwa');
  if (installBtn) installBtn.classList.remove('hidden');
});

function applySavedTheme(): void {
  const saved = localStorage.getItem('alharamain_theme');
  if (saved === 'dark') {
    document.documentElement.classList.add('dark');
  }
}

function toggleTheme(): void {
  const isDark = document.documentElement.classList.toggle('dark');
  localStorage.setItem('alharamain_theme', isDark ? 'dark' : 'light');
  const icon = document.getElementById('themeToggleIcon');
  if (icon) icon.className = isDark ? 'fa-solid fa-sun text-amber-300' : 'fa-solid fa-moon text-slate-300';
}

function switchToTab(tab: TabKey): void {
  activeTab = tab;
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) => {
    const isAct = b.dataset.tab === activeTab;
    b.classList.toggle('active', isAct);
    b.classList.toggle('text-slate-300', !isAct);
  });
  renderCurrentTab();
}

function openCommandPalette(): void {
  const body = openModal(
    '🔎 البحث الشامل السريع (الطلبيات والتحويلات والعملاء)',
    `
      <div class="space-y-3">
        <input id="cmdSearchInput" type="text" placeholder="اكتب اسم عميل، رقم هاتف، كود طلب ORD-... أو كود تحويل IN-..."
          class="w-full px-4 py-3 rounded-2xl border-2 border-emerald-500 text-sm font-bold outline-none" autofocus />
        <div id="cmdResults" class="space-y-2 max-h-80 overflow-y-auto"></div>
      </div>`,
    'max-w-xl'
  );

  const input = body.querySelector<HTMLInputElement>('#cmdSearchInput')!;
  const resultsEl = body.querySelector<HTMLDivElement>('#cmdResults')!;

  const renderResults = (q: string) => {
    const query = q.trim().toLowerCase();
    if (!query) {
      resultsEl.innerHTML = '<p class="text-center text-slate-400 py-6 font-bold">ابدأ الكتابة للبحث الفوري في كل سجلات البوت...</p>';
      return;
    }

    const orderHits = getOrdersCache()
      .filter((o) => `${o.id} ${o.customer_name} ${o.phone} ${o.address}`.toLowerCase().includes(query))
      .slice(0, 6);
    const trfHits = getTransfersCache()
      .filter((t) => `${t.id} ${t.customer_name} ${t.recipient} ${t.purpose}`.toLowerCase().includes(query))
      .slice(0, 6);

    if (!orderHits.length && !trfHits.length) {
      resultsEl.innerHTML = '<p class="text-center text-slate-400 py-6 font-bold">لا توجد نتائج مطابقة</p>';
      return;
    }

    resultsEl.innerHTML = [
      ...orderHits.map(
        (o) => `
        <button data-cmd-ord="${escapeHtml(o.customer_name || o.id)}" class="w-full text-right p-3 rounded-xl border border-slate-200 hover:border-emerald-400 bg-slate-50 flex justify-between items-center cursor-pointer transition">
          <div>
            <div class="font-bold text-slate-900">📦 ${escapeHtml(o.customer_name || '-')} <span class="font-mono text-[11px] text-slate-500">(${escapeHtml(o.id)})</span></div>
            <div class="text-[11px] text-slate-500">${escapeHtml(o.phone || '-')} • ${escapeHtml(o.message_date)}</div>
          </div>
          <span class="font-mono font-extrabold text-emerald-700">${formatMoney(o.collection_amount)}</span>
        </button>`
      ),
      ...trfHits.map(
        (t) => `
        <button data-cmd-trf="${escapeHtml(t.customer_name || t.id)}" class="w-full text-right p-3 rounded-xl border border-slate-200 hover:border-indigo-400 bg-slate-50 flex justify-between items-center cursor-pointer transition">
          <div>
            <div class="font-bold text-slate-900">💸 ${escapeHtml(t.customer_name || '-')} <span class="font-mono text-[11px] text-indigo-600">(${escapeHtml(t.id)})</span></div>
            <div class="text-[11px] text-slate-500">${escapeHtml(t.recipient || '-')} • ${escapeHtml(t.message_date)}</div>
          </div>
          <span class="font-mono font-extrabold text-indigo-700">${formatMoney(t.amount)}</span>
        </button>`
      ),
    ].join('');

    resultsEl.querySelectorAll<HTMLButtonElement>('[data-cmd-ord]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setOrdersSearch(btn.dataset.cmdOrd || '');
        closeModal();
        switchToTab('orders');
      });
    });
    resultsEl.querySelectorAll<HTMLButtonElement>('[data-cmd-trf]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setTransfersSearch(btn.dataset.cmdTrf || '');
        closeModal();
        switchToTab('transfers');
      });
    });
  };

  renderResults('');
  input.focus();
  input.addEventListener('input', () => renderResults(input.value));
}

window.addEventListener('open-command-palette', openCommandPalette);
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    openCommandPalette();
  } else if (e.key === 'Escape') {
    closeModal();
  }
});

async function bootstrap(): Promise<void> {
  applySavedTheme();
  const root = document.getElementById('app')!;
  if (!isDashboardConfigured()) {
    renderLoginPage(root, () => void bootstrap());
    return;
  }

  const sb = getSupabase();
  const { data } = await sb.auth.getSession();
  if (!data.session) {
    renderLoginPage(root, () => void bootstrap());
    return;
  }

  renderShell(root, data.session.user.email || '');
  await loadAllInitialData();
  renderCurrentTab();
  startRealtimeListeners();
  void pollBotStatus();
  setInterval(() => void pollBotStatus(), 15_000);
}

function renderShell(root: HTMLElement, userEmail: string): void {
  const isDark = document.documentElement.classList.contains('dark');

  root.innerHTML = `
    <header class="glass-header text-white shadow-2xl sticky top-0 z-40 border-b border-white/10">
      <div class="max-w-7xl mx-auto px-4 py-2.5 flex flex-wrap justify-between items-center gap-3">
        <!-- Brand with Custom Taskbar Icon -->
        <button id="brandHomeBtn" type="button" class="flex items-center gap-3 text-right cursor-pointer group">
          <img src="/icon-192.png" alt="بوابة الحرمين" class="w-10 h-10 rounded-xl shadow-lg group-hover:scale-105 transition" />
          <div>
            <h1 class="font-black text-base leading-tight tracking-tight">بوابة الحرمين — وسط الدلتا</h1>
            <p class="text-[11px] text-emerald-300/90 font-semibold">منظومة سحابية لحظية V2</p>
          </div>
        </button>

        <!-- Executive Navigation -->
        <nav class="flex flex-wrap items-center gap-1 bg-white/5 p-1 rounded-2xl border border-white/10">
          <button data-tab="overview" class="nav-pill active px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5">
            <i class="fa-solid fa-gauge-high"></i><span>الرئيسية</span>
          </button>
          <button data-tab="orders" class="nav-pill px-3 py-1.5 rounded-xl text-xs font-bold text-slate-300 hover:text-white flex items-center gap-1.5">
            <i class="fa-solid fa-boxes-stacked"></i><span>الطلبيات</span>
            <span id="badgeOrdersCount" class="bg-white/15 text-[10px] px-1.5 rounded font-mono">0</span>
          </button>
          <button data-tab="transfers" class="nav-pill px-3 py-1.5 rounded-xl text-xs font-bold text-slate-300 hover:text-white flex items-center gap-1.5">
            <i class="fa-solid fa-money-bill-transfer"></i><span>التحويلات</span>
            <span id="badgeTransfersCount" class="bg-white/15 text-[10px] px-1.5 rounded font-mono">0</span>
          </button>
          <button data-tab="outflows" class="nav-pill px-3 py-1.5 rounded-xl text-xs font-bold text-slate-300 hover:text-white flex items-center gap-1.5">
            <i class="fa-solid fa-arrow-trend-down text-rose-400"></i><span>المنصرف</span>
            <span id="badgeOutflowsCount" class="bg-rose-500/30 text-rose-200 text-[10px] px-1.5 rounded font-mono">0</span>
          </button>
          <button data-tab="reconciliation" class="nav-pill px-3 py-1.5 rounded-xl text-xs font-bold text-slate-300 hover:text-white flex items-center gap-1.5">
            <i class="fa-solid fa-scale-balanced"></i><span>التسوية</span>
          </button>
          <button data-tab="audit" class="nav-pill px-3 py-1.5 rounded-xl text-xs font-bold text-slate-300 hover:text-white flex items-center gap-1.5">
            <i class="fa-solid fa-shield-halved text-cyan-400"></i><span>التدقيق</span>
            <span id="badgeAuditIssues" class="hidden bg-rose-500 text-white text-[10px] px-1.5 rounded font-mono">0</span>
          </button>
          <button data-tab="settings" class="nav-pill px-3 py-1.5 rounded-xl text-xs font-bold text-slate-300 hover:text-white flex items-center gap-1.5">
            <i class="fa-solid fa-sliders text-amber-400"></i><span>التحكم</span>
          </button>
        </nav>

        <!-- Right Executive Utilities -->
        <div class="flex items-center gap-1.5">
          <button id="btnCmdSearch" type="button" title="بحث سريع شامل (Ctrl+K)"
            class="px-2.5 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold border border-white/10 cursor-pointer flex items-center gap-1.5">
            <i class="fa-solid fa-magnifying-glass text-emerald-300"></i>
            <span class="hidden xl:inline text-[11px] text-slate-300 font-mono">Ctrl+K</span>
          </button>

          <button id="btnInstallPwa" type="button" title="تثبيت التطبيق على شريط المهام"
            class="${deferredInstallPrompt ? '' : 'hidden'} px-2.5 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-extrabold cursor-pointer flex items-center gap-1">
            <i class="fa-solid fa-desktop"></i>
            <span class="hidden md:inline">تثبيت</span>
          </button>

          <button id="btnThemeToggle" type="button" title="تبديل الوضع الليلي / النهاري"
            class="w-8 h-8 rounded-xl bg-white/10 hover:bg-white/20 border border-white/10 flex items-center justify-center cursor-pointer">
            <i id="themeToggleIcon" class="${isDark ? 'fa-solid fa-sun text-amber-300' : 'fa-solid fa-moon text-slate-300'}"></i>
          </button>

          <button id="botStatusPill" type="button"
            class="flex items-center gap-2 px-3 py-1.5 rounded-full bg-white/10 hover:bg-white/20 text-xs font-bold border border-white/15 cursor-pointer">
            <span class="w-2.5 h-2.5 rounded-full bg-yellow-400 animate-pulse"></span>
            <span>جاري الفحص...</span>
          </button>

          <button id="btnSignOut" title="تسجيل الخروج (${userEmail})"
            class="w-8 h-8 rounded-xl bg-white/10 hover:bg-rose-600 text-xs font-bold border border-white/10 flex items-center justify-center cursor-pointer transition">
            <i class="fa-solid fa-right-from-bracket"></i>
          </button>
        </div>
      </div>
    </header>

    <div id="globalQrBanner" class="hidden max-w-md mx-auto mt-5 px-4">
      <div class="bg-white border-2 border-emerald-500 rounded-2xl p-5 text-center shadow-lg">
        <div class="text-xs font-extrabold text-emerald-700 mb-1">📱 ربط واتساب مطلوب (مرة واحدة فقط)</div>
        <h3 class="font-bold text-slate-900 text-sm mb-1">امسح رمز QR من WhatsApp Business</h3>
        <p class="text-[11px] text-slate-500 mb-3">الأجهزة المرتبطة ⬅️ ربط جهاز (يتحدث الرمز تلقائياً)</p>
        <img id="globalQrImg" src="" alt="WhatsApp QR Code" class="w-56 h-56 mx-auto" />
      </div>
    </div>

    <main id="tabContent" class="max-w-7xl mx-auto px-4 py-6"></main>`;

  root.querySelector('#brandHomeBtn')?.addEventListener('click', () => switchToTab('overview'));
  root.querySelector('#btnCmdSearch')?.addEventListener('click', openCommandPalette);
  root.querySelector('#btnThemeToggle')?.addEventListener('click', toggleTheme);
  root.querySelector('#botStatusPill')?.addEventListener('click', () => switchToTab('settings'));

  root.querySelector('#btnInstallPwa')?.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    await deferredInstallPrompt.prompt();
    deferredInstallPrompt = null;
    root.querySelector('#btnInstallPwa')?.classList.add('hidden');
  });

  root.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchToTab((btn.dataset.tab as TabKey) || 'overview'));
  });

  root.querySelector('#btnSignOut')?.addEventListener('click', async () => {
    await getSupabase().auth.signOut();
    window.location.reload();
  });
}

async function loadAllInitialData(): Promise<void> {
  const [settingsRes] = await Promise.allSettled([
    getSupabase().from('bot_settings').select('*').eq('id', 1).maybeSingle(),
    loadOrdersData(),
    loadTransfersData(),
    loadOutflowsData(),
    loadReceiptAuditsData(),
  ]);
  if (settingsRes.status === 'fulfilled' && settingsRes.value.data) {
    cachedSettings = settingsRes.value.data as BotSettingsRecord;
  }
}

function renderCurrentTab(): void {
  const container = document.getElementById('tabContent');
  if (!container) return;
  const openingBal = Number(cachedSettings?.office_wallet_opening_balance ?? 52317.27);

  if (activeTab === 'overview') {
    renderOverviewTab(container, {
      orders: getOrdersCache(),
      transfers: getTransfersCache(),
      outflows: getOutflowsCache(),
      receiptAudits: getReceiptAuditsCache(),
      settings: cachedSettings,
      onNavigate: (tab) => switchToTab(tab),
      onRefreshAll: async () => {
        await loadAllInitialData();
        renderCurrentTab();
      },
    });
  } else if (activeTab === 'orders') {
    renderOrdersTab(container);
  } else if (activeTab === 'transfers') {
    renderTransfersTab(container, getOutflowsCache(), openingBal);
  } else if (activeTab === 'outflows') {
    renderOutflowsTab(container);
  } else if (activeTab === 'reconciliation') {
    void renderReconciliationTab(container, false);
  } else if (activeTab === 'audit') {
    void renderAuditTab(container, false);
  } else if (activeTab === 'settings') {
    void renderSettingsTab(container, latestBotStatus, (updated) => {
      cachedSettings = updated;
    });
  }
}

async function pollBotStatus(): Promise<void> {
  const pill = document.getElementById('botStatusPill');
  if (!pill) return;
  if (!isWorkerConfigured()) {
    pill.innerHTML = '<span class="w-2.5 h-2.5 rounded-full bg-slate-400"></span><span>Worker غير مربوط</span>';
    return;
  }
  try {
    latestBotStatus = await workerFetch<BotStatusResponse>('/api/status');
    const st = latestBotStatus.status;
    if (st === 'CONNECTED') {
      pill.innerHTML = '<span class="w-2.5 h-2.5 rounded-full bg-emerald-400"></span><span>واتساب متصل</span>';
    } else if (st === 'QR_READY') {
      pill.innerHTML = '<span class="w-2.5 h-2.5 rounded-full bg-amber-400 animate-pulse"></span><span>ينتظر مسح QR</span>';
    } else {
      pill.innerHTML = `<span class="w-2.5 h-2.5 rounded-full bg-rose-500"></span><span>${st}</span>`;
    }

    const globalQrBanner = document.getElementById('globalQrBanner');
    const globalQrImg = document.getElementById('globalQrImg') as HTMLImageElement | null;
    if (globalQrBanner && globalQrImg) {
      if (latestBotStatus.qrDataUrl && st === 'QR_READY' && activeTab !== 'settings') {
        globalQrImg.src = latestBotStatus.qrDataUrl;
        globalQrBanner.classList.remove('hidden');
      } else {
        globalQrBanner.classList.add('hidden');
      }
    }

    const qrBox = document.getElementById('liveQrBox');
    const qrImg = document.getElementById('liveQrImg') as HTMLImageElement | null;
    if (qrBox && qrImg) {
      if (latestBotStatus.qrDataUrl && st === 'QR_READY') {
        qrImg.src = latestBotStatus.qrDataUrl;
        qrBox.classList.remove('hidden');
      } else {
        qrBox.classList.add('hidden');
      }
    }
  } catch {
    pill.innerHTML = '<span class="w-2.5 h-2.5 rounded-full bg-rose-500"></span><span>Worker متوقف</span>';
  }
}

function startRealtimeListeners(): void {
  if (realtimeStarted) return;
  realtimeStarted = true;
  const sb = getSupabase();

  sb.channel('bot-live-updates')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'bot_orders' }, async () => {
      await loadOrdersData();
      if (activeTab === 'orders' || activeTab === 'overview') renderCurrentTab();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'bot_transfers' }, async () => {
      await loadTransfersData();
      if (activeTab === 'transfers' || activeTab === 'overview') renderCurrentTab();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'bot_outflows' }, async () => {
      await loadOutflowsData();
      if (activeTab === 'outflows' || activeTab === 'transfers' || activeTab === 'overview') renderCurrentTab();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'bot_cash_office' }, async () => {
      await loadOutflowsData();
      if (activeTab === 'outflows' || activeTab === 'overview') renderCurrentTab();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'bot_receipt_audits' }, async () => {
      await loadReceiptAuditsData();
      showToast('تم رصد وتدقيق إيصال جديد تلقائياً عبر Gemini Vision 👁️', 'info');
      if (activeTab === 'audit' || activeTab === 'overview') renderCurrentTab();
    })
    .subscribe();
}

void bootstrap();
