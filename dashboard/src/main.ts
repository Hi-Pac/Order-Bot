import './style.css';
import { getSupabase, isDashboardConfigured } from './lib/supabase';
import { showToast } from './lib/utils';
import { isWorkerConfigured, workerFetch } from './lib/workerApi';
import { loadReceiptAuditsData, renderAuditTab } from './pages/audit';
import { renderLoginPage } from './pages/login';
import { loadOrdersData, renderOrdersTab } from './pages/orders';
import { loadOutflowsData, renderOutflowsTab } from './pages/outflows';
import { renderReconciliationTab } from './pages/reconciliation';
import { renderSettingsTab } from './pages/settings';
import { loadTransfersData, renderTransfersTab } from './pages/transfers';
import { BotStatusResponse } from './types';

type TabKey = 'orders' | 'transfers' | 'outflows' | 'reconciliation' | 'audit' | 'settings';

let activeTab: TabKey = 'orders';
let latestBotStatus: BotStatusResponse | null = null;
let realtimeStarted = false;

async function bootstrap(): Promise<void> {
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
  root.innerHTML = `
    <header class="bg-slate-900 text-white shadow-xl sticky top-0 z-40 border-b border-slate-800">
      <div class="max-w-7xl mx-auto px-4 py-2.5 flex flex-wrap justify-between items-center gap-3">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl bg-emerald-600 flex items-center justify-center text-xl shadow">
            <i class="fa-brands fa-whatsapp text-white"></i>
          </div>
          <div>
            <h1 class="font-bold text-base leading-tight">بوابة متابعة الطلبيات والتحويلات V2</h1>
            <p class="text-[11px] text-slate-400">سحابي لحظي (Supabase + Cloudflare)</p>
          </div>
        </div>

        <nav class="flex flex-wrap items-center gap-1 bg-slate-800 p-1 rounded-xl border border-slate-700">
          <button data-tab="orders" class="tab-btn active px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5">
            <i class="fa-solid fa-boxes-stacked"></i><span>الطلبيات</span>
            <span id="badgeOrdersCount" class="bg-white/20 text-[10px] px-1.5 rounded font-mono">0</span>
          </button>
          <button data-tab="transfers" class="tab-btn px-3 py-1.5 rounded-lg text-xs font-bold text-slate-300 hover:text-white flex items-center gap-1.5">
            <i class="fa-solid fa-money-bill-transfer"></i><span>التحويلات</span>
            <span id="badgeTransfersCount" class="bg-white/20 text-[10px] px-1.5 rounded font-mono">0</span>
          </button>
          <button data-tab="outflows" class="tab-btn px-3 py-1.5 rounded-lg text-xs font-bold text-slate-300 hover:text-white flex items-center gap-1.5">
            <i class="fa-solid fa-arrow-trend-down text-rose-400"></i><span>المنصرف</span>
            <span id="badgeOutflowsCount" class="bg-rose-500/30 text-rose-200 text-[10px] px-1.5 rounded font-mono">0</span>
          </button>
          <button data-tab="reconciliation" class="tab-btn px-3 py-1.5 rounded-lg text-xs font-bold text-slate-300 hover:text-white flex items-center gap-1.5">
            <i class="fa-solid fa-scale-balanced"></i><span>التسوية</span>
          </button>
          <button data-tab="audit" class="tab-btn px-3 py-1.5 rounded-lg text-xs font-bold text-slate-300 hover:text-white flex items-center gap-1.5">
            <i class="fa-solid fa-shield-halved text-cyan-400"></i><span>التدقيق</span>
            <span id="badgeAuditIssues" class="hidden bg-rose-500 text-white text-[10px] px-1.5 rounded font-mono">0</span>
          </button>
          <button data-tab="settings" class="tab-btn px-3 py-1.5 rounded-lg text-xs font-bold text-slate-300 hover:text-white flex items-center gap-1.5">
            <i class="fa-solid fa-sliders text-amber-400"></i><span>التحكم</span>
          </button>
        </nav>

        <div class="flex items-center gap-2">
          <button id="botStatusPill" type="button" class="flex items-center gap-2 px-3 py-1.5 rounded-full bg-slate-800 hover:bg-slate-700 text-xs font-bold border border-slate-700 cursor-pointer">
            <span class="w-2.5 h-2.5 rounded-full bg-yellow-400 animate-pulse"></span>
            <span>جاري الفحص...</span>
          </button>
          <button id="btnSignOut" title="${userEmail}" class="px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-rose-700 text-xs font-bold border border-slate-700 cursor-pointer">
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

  root.querySelector('#botStatusPill')?.addEventListener('click', () => {
    activeTab = 'settings';
    root.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === 'settings');
      b.classList.toggle('text-slate-300', b.dataset.tab !== 'settings');
    });
    renderCurrentTab();
  });

  root.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTab = (btn.dataset.tab as TabKey) || 'orders';
      root.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) => {
        b.classList.toggle('active', b.dataset.tab === activeTab);
        b.classList.toggle('text-slate-300', b.dataset.tab !== activeTab);
      });
      renderCurrentTab();
    });
  });

  root.querySelector('#btnSignOut')?.addEventListener('click', async () => {
    await getSupabase().auth.signOut();
    window.location.reload();
  });
}

async function loadAllInitialData(): Promise<void> {
  await Promise.allSettled([
    loadOrdersData(),
    loadTransfersData(),
    loadOutflowsData(),
    loadReceiptAuditsData(),
  ]);
}

function renderCurrentTab(): void {
  const container = document.getElementById('tabContent');
  if (!container) return;
  if (activeTab === 'orders') renderOrdersTab(container);
  else if (activeTab === 'transfers') renderTransfersTab(container);
  else if (activeTab === 'outflows') renderOutflowsTab(container);
  else if (activeTab === 'reconciliation') void renderReconciliationTab(container, false);
  else if (activeTab === 'audit') void renderAuditTab(container, false);
  else if (activeTab === 'settings') void renderSettingsTab(container, latestBotStatus);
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
      if (activeTab === 'orders') renderCurrentTab();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'bot_transfers' }, async () => {
      await loadTransfersData();
      if (activeTab === 'transfers') renderCurrentTab();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'bot_outflows' }, async () => {
      await loadOutflowsData();
      if (activeTab === 'outflows') renderCurrentTab();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'bot_receipt_audits' }, async () => {
      await loadReceiptAuditsData();
      showToast('تم رصد وتدقيق إيصال جديد تلقائياً', 'info');
      if (activeTab === 'audit') renderCurrentTab();
    })
    .subscribe();
}

void bootstrap();
