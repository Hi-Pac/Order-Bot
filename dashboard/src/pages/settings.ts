import { escapeHtml, showToast } from '../lib/utils';
import { workerFetch } from '../lib/workerApi';
import { BotSettingsRecord, BotStatusResponse } from '../types';

interface SettingsPayload {
  settings: BotSettingsRecord;
  botStatus: string;
  groups: Array<{ id: string; name: string }>;
  integrations: { erp: boolean; gemini: boolean; telegram: boolean };
}

export async function renderSettingsTab(container: HTMLElement, statusObj: BotStatusResponse | null): Promise<void> {
  container.innerHTML = `<div class="p-8 text-center text-slate-400 font-bold"><i class="fa-solid fa-spinner fa-spin"></i> جاري تحميل غرفة التحكم...</div>`;

  try {
    const data = await workerFetch<SettingsPayload>('/api/settings');
    const s = data.settings;

    container.innerHTML = `
      <div class="space-y-5">
        ${
          statusObj?.qrDataUrl
            ? `
          <div id="liveQrBox" class="bg-white border-2 border-emerald-500 rounded-2xl p-6 text-center max-w-md mx-auto shadow">
            <h3 class="font-bold text-slate-900 mb-2">امسح رمز QR من WhatsApp Business</h3>
            <p class="text-[11px] text-slate-500 mb-3">يتحدث الرمز تلقائياً كل بضع ثوانٍ — افتح الأجهزة المرتبطة ⬅️ ربط جهاز</p>
            <img id="liveQrImg" src="${statusObj.qrDataUrl}" alt="QR Code" class="w-60 h-60 mx-auto" />
          </div>`
            : `<div id="liveQrBox" class="hidden bg-white border-2 border-emerald-500 rounded-2xl p-6 text-center max-w-md mx-auto shadow">
            <h3 class="font-bold text-slate-900 mb-2">امسح رمز QR من WhatsApp Business</h3>
            <p class="text-[11px] text-slate-500 mb-3">يتحدث الرمز تلقائياً كل بضع ثوانٍ — افتح الأجهزة المرتبطة ⬅️ ربط جهاز</p>
            <img id="liveQrImg" src="" alt="QR Code" class="w-60 h-60 mx-auto" />
          </div>`
        }

        <div class="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <form id="settingsForm" class="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-4">
            <h3 class="font-bold text-slate-900 text-sm border-b pb-2">⚙️ إعدادات البوت والمحاسبة (محفوظة في Supabase)</h3>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <label class="flex items-center gap-2 font-bold">
                <input name="enable_bot_replies" type="checkbox" ${s.enable_bot_replies ? 'checked' : ''} /> ردود البوت العامة
              </label>
              <label class="flex items-center gap-2 font-bold">
                <input name="enable_orders_processing" type="checkbox" ${s.enable_orders_processing ? 'checked' : ''} /> معالجة الطلبيات
              </label>
              <label class="flex items-center gap-2 font-bold">
                <input name="enable_orders_bot_replies" type="checkbox" ${s.enable_orders_bot_replies ? 'checked' : ''} /> ردود جروب الطلبيات
              </label>
              <label class="flex items-center gap-2 font-bold">
                <input name="enable_ai_order_fallback" type="checkbox" ${s.enable_ai_order_fallback ? 'checked' : ''} /> Gemini Flash Fallback للطلبيات
              </label>
              <label class="flex items-center gap-2 font-bold">
                <input name="enable_transfers_processing" type="checkbox" ${s.enable_transfers_processing ? 'checked' : ''} /> معالجة التحويلات (Strict Mode)
              </label>
              <label class="flex items-center gap-2 font-bold">
                <input name="enable_transfers_bot_replies" type="checkbox" ${s.enable_transfers_bot_replies ? 'checked' : ''} /> ردود جروب التحويلات والمنصرف
              </label>
              <label class="flex items-center gap-2 font-bold">
                <input name="enable_outflows_processing" type="checkbox" ${s.enable_outflows_processing ? 'checked' : ''} /> معالجة جروب المصنع
              </label>
              <label class="flex items-center gap-2 font-bold">
                <input name="enable_schedule" type="checkbox" ${s.enable_schedule ? 'checked' : ''} /> جدول ساعات العمل
              </label>
            </div>

            <div class="grid grid-cols-2 gap-3 text-xs">
              <div>
                <label class="block font-bold text-slate-600 mb-1">بداية العمل</label>
                <input name="work_start_time" type="time" value="${escapeHtml(s.work_start_time)}" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono" />
              </div>
              <div>
                <label class="block font-bold text-slate-600 mb-1">نهاية العمل</label>
                <input name="work_end_time" type="time" value="${escapeHtml(s.work_end_time)}" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono" />
              </div>
            </div>

            <div class="text-xs">
              <label class="block font-bold text-slate-600 mb-1">الرصيد الافتتاحي لمحفظة المكتب (ج.م)</label>
              <input name="office_wallet_opening_balance" type="number" step="0.01" value="${Number(s.office_wallet_opening_balance) || 0}"
                class="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono font-bold" />
            </div>

            <div class="grid grid-cols-1 gap-2 text-xs">
              <div>
                <label class="block font-bold text-slate-600 mb-1">معرف جروب الطلبيات</label>
                <input name="orders_group_id" type="text" value="${escapeHtml(s.orders_group_id)}" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono" />
              </div>
              <div>
                <label class="block font-bold text-slate-600 mb-1">معرف جروب التحويلات</label>
                <input name="transfers_group_id" type="text" value="${escapeHtml(s.transfers_group_id)}" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono" />
              </div>
              <div>
                <label class="block font-bold text-slate-600 mb-1">معرف جروب تحويلات المصنع</label>
                <input name="factory_transfers_group_id" type="text" value="${escapeHtml(s.factory_transfers_group_id)}" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono" />
              </div>
            </div>

            <button type="submit" class="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer">
              <i class="fa-solid fa-floppy-disk"></i> حفظ الإعدادات
            </button>
          </form>

          <div class="space-y-5">
            <div class="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-3 text-xs">
              <h3 class="font-bold text-slate-900 text-sm border-b pb-2">🔌 حالة التكاملات السحابية</h3>
              <div class="flex justify-between"><span>Elharamain ERP (قراءة فقط):</span><b>${data.integrations.erp ? '✅ متصل' : '⚠️ غير مضبوط'}</b></div>
              <div class="flex justify-between"><span>Gemini AI (Vision + Fallback):</span><b>${data.integrations.gemini ? '✅ مفعّل' : '⚠️ غير مضبوط'}</b></div>
              <div class="flex justify-between"><span>تنبيهات Telegram:</span><b>${data.integrations.telegram ? '✅ مفعّل' : '⚠️ غير مضبوط في .env'}</b></div>
              <button id="btnTestTelegram" class="w-full py-2 rounded-xl bg-sky-600 hover:bg-sky-700 text-white font-bold cursor-pointer">
                <i class="fa-brands fa-telegram"></i> إرسال رسالة اختبار Telegram
              </button>
            </div>

            <div class="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-3 text-xs">
              <h3 class="font-bold text-slate-900 text-sm border-b pb-2">📱 ربط وإدارة محرك واتساب</h3>
              <div class="flex gap-2">
                <input id="pairPhoneInput" type="text" placeholder="رقم واتساب بالصيغة الدولية مثل 2010xxxxxxxx" class="flex-1 px-3 py-2 rounded-xl border border-slate-300 font-mono" />
                <button id="btnRequestPairCode" class="px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold cursor-pointer">كود ربط</button>
              </div>
              <div class="flex gap-2">
                <button id="btnRestartBot" class="flex-1 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-white font-bold cursor-pointer">إعادة تشغيل المحرك</button>
                <button id="btnLogoutBot" class="flex-1 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold cursor-pointer">تسجيل خروج ومسح الجلسة</button>
              </div>
            </div>
          </div>
        </div>
      </div>`;

    container.querySelector<HTMLFormElement>('#settingsForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.target as HTMLFormElement;
      const fd = new FormData(form);
      const body = {
        enable_bot_replies: fd.has('enable_bot_replies'),
        enable_orders_processing: fd.has('enable_orders_processing'),
        enable_orders_bot_replies: fd.has('enable_orders_bot_replies'),
        enable_ai_order_fallback: fd.has('enable_ai_order_fallback'),
        enable_transfers_processing: fd.has('enable_transfers_processing'),
        enable_transfers_bot_replies: fd.has('enable_transfers_bot_replies'),
        enable_outflows_processing: fd.has('enable_outflows_processing'),
        enable_schedule: fd.has('enable_schedule'),
        work_start_time: String(fd.get('work_start_time') || '07:30'),
        work_end_time: String(fd.get('work_end_time') || '17:30'),
        office_wallet_opening_balance: Number(fd.get('office_wallet_opening_balance')) || 0,
        orders_group_id: String(fd.get('orders_group_id') || '').trim(),
        transfers_group_id: String(fd.get('transfers_group_id') || '').trim(),
        factory_transfers_group_id: String(fd.get('factory_transfers_group_id') || '').trim(),
      };
      try {
        await workerFetch('/api/settings', { method: 'POST', body: JSON.stringify(body) });
        showToast('تم حفظ الإعدادات في Supabase بنجاح', 'success');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'فشل حفظ الإعدادات', 'error');
      }
    });

    container.querySelector('#btnTestTelegram')?.addEventListener('click', async () => {
      try {
        const res = await workerFetch<{ message: string }>('/api/bot/test-telegram', { method: 'POST' });
        showToast(res.message, 'success');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'تعذر الإرسال', 'error');
      }
    });

    container.querySelector('#btnRequestPairCode')?.addEventListener('click', async () => {
      const phoneNumber = container.querySelector<HTMLInputElement>('#pairPhoneInput')?.value.trim() || '';
      if (!phoneNumber) return showToast('أدخل رقم الهاتف أولاً', 'error');
      try {
        const res = await workerFetch<{ code: string }>('/api/pair-code', {
          method: 'POST',
          body: JSON.stringify({ phoneNumber }),
        });
        alert(`كود الربط الخاص بك: ${res.code}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'تعذر طلب كود الربط', 'error');
      }
    });

    container.querySelector('#btnRestartBot')?.addEventListener('click', async () => {
      try {
        const res = await workerFetch<{ message: string }>('/api/bot/restart', { method: 'POST' });
        showToast(res.message, 'info');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'تعذر إعادة التشغيل', 'error');
      }
    });

    container.querySelector('#btnLogoutBot')?.addEventListener('click', async () => {
      if (!confirm('سيتم فصل جلسة واتساب السحابية وطلب مسح QR جديد. هل أنت متأكد؟')) return;
      try {
        const res = await workerFetch<{ message: string }>('/api/bot/logout', { method: 'POST' });
        showToast(res.message, 'info');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'تعذر تسجيل الخروج', 'error');
      }
    });
  } catch (err) {
    container.innerHTML = `<div class="p-6 rounded-2xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold">❌ ${escapeHtml(err instanceof Error ? err.message : 'تعذر الاتصال بالـ Worker')}</div>`;
  }
}
