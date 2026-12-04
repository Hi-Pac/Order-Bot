import { escapeHtml, showToast } from '../lib/utils';
import { workerFetch } from '../lib/workerApi';
import { BotSettingsRecord, BotStatusResponse } from '../types';

interface SettingsPayload {
  settings: BotSettingsRecord;
  botStatus: string;
  groups: Array<{ id: string; name: string }>;
  integrations: { erp: boolean; gemini: boolean; telegram: boolean };
}

const WEEK_DAYS = [
  { num: 6, label: 'السبت' },
  { num: 0, label: 'الأحد' },
  { num: 1, label: 'الاثنين' },
  { num: 2, label: 'الثلاثاء' },
  { num: 3, label: 'الأربعاء' },
  { num: 4, label: 'الخميس' },
  { num: 5, label: 'الجمعة' },
];

export async function renderSettingsTab(
  container: HTMLElement,
  statusObj: BotStatusResponse | null,
  onSettingsSaved?: (s: BotSettingsRecord) => void
): Promise<void> {
  container.innerHTML = `<div class="p-8 text-center text-slate-400 font-bold"><i class="fa-solid fa-spinner fa-spin"></i> جاري تحميل غرفة التحكم...</div>`;

  try {
    const data = await workerFetch<SettingsPayload>('/api/settings');
    const s = data.settings;
    const groups = data.groups || [];
    const selectedOffDays = new Set<number>(Array.isArray(s.off_days) ? s.off_days : []);

    const buildGroupOptions = (currentId: string) => {
      const list = [...groups];
      if (currentId && !list.some((g) => g.id === currentId)) {
        list.unshift({ id: currentId, name: currentId });
      }
      return list
        .map((g) => `<option value="${escapeHtml(g.id)}" ${g.id === currentId ? 'selected' : ''}>${escapeHtml(g.name)} (${escapeHtml(g.id.slice(0, 12))}...)</option>`)
        .join('');
    };

    const distText = (s.distributor_groups || [])
      .map((d) => `${d.distributor}: ${(d.subCustomers || []).join('، ')}`)
      .join('\n');

    container.innerHTML = `
      <div class="space-y-5 animate-fade-in">
        <!-- Quick Silent Mode Master Banner -->
        <div class="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm flex flex-wrap items-center justify-between gap-3">
          <div class="flex items-center gap-3">
            <div class="w-11 h-11 rounded-2xl ${s.enable_bot_replies ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'} flex items-center justify-center text-lg">
              <i class="fa-solid ${s.enable_bot_replies ? 'fa-volume-high' : 'fa-volume-xmark'}"></i>
            </div>
            <div>
              <h3 class="font-extrabold text-sm text-slate-900">
                ${s.enable_bot_replies ? 'وضع الردود التلقائية: مفعّل 🔊' : 'وضع المراقبة الصامت: مفعّل 🔇 (يسجّل بدون ردود على الجروبات)'}
              </h3>
              <p class="text-[11px] text-slate-500">يمكنك التبديل الفوري بين الرد التلقائي والمراقبة الصامتة بضغطة واحدة دون إيقاف التسجيل</p>
            </div>
          </div>
          <button id="btnQuickSilentToggle" type="button"
            class="px-4 py-2 rounded-xl text-xs font-extrabold cursor-pointer transition ${
              s.enable_bot_replies
                ? 'bg-amber-500 hover:bg-amber-600 text-white'
                : 'bg-emerald-600 hover:bg-emerald-700 text-white'
            }">
            ${s.enable_bot_replies ? '🔇 تفعيل الوضع الصامت الآن' : '🔊 إعادة تشغيل ردود البوت'}
          </button>
        </div>

        <div id="liveQrBox" class="${statusObj?.qrDataUrl ? '' : 'hidden'} bg-white border-2 border-emerald-500 rounded-2xl p-6 text-center max-w-md mx-auto shadow">
          <h3 class="font-bold text-slate-900 mb-1">امسح رمز QR من WhatsApp Business</h3>
          <p class="text-[11px] text-slate-500 mb-3">يتحدث الرمز تلقائياً — الأجهزة المرتبطة ⬅️ ربط جهاز</p>
          <img id="liveQrImg" src="${statusObj?.qrDataUrl || ''}" alt="QR Code" class="w-60 h-60 mx-auto" />
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <form id="settingsForm" class="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-4">
            <div class="flex items-center justify-between border-b pb-2">
              <h3 class="font-extrabold text-slate-900 text-sm">⚙️ إعدادات البوت والمحاسبة (Supabase)</h3>
              <button id="btnRefreshGroups" type="button" class="text-[11px] font-bold text-indigo-600 hover:underline cursor-pointer">
                <i class="fa-solid fa-rotate"></i> تحديث الجروبات (${groups.length})
              </button>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
              <label class="flex items-center gap-2 font-bold p-2 rounded-xl bg-slate-50"><input name="enable_bot_replies" type="checkbox" ${s.enable_bot_replies ? 'checked' : ''} /> ردود البوت العامة</label>
              <label class="flex items-center gap-2 font-bold p-2 rounded-xl bg-slate-50"><input name="enable_orders_processing" type="checkbox" ${s.enable_orders_processing ? 'checked' : ''} /> معالجة الطلبيات</label>
              <label class="flex items-center gap-2 font-bold p-2 rounded-xl bg-slate-50"><input name="enable_orders_bot_replies" type="checkbox" ${s.enable_orders_bot_replies ? 'checked' : ''} /> ردود جروب الطلبيات</label>
              <label class="flex items-center gap-2 font-bold p-2 rounded-xl bg-slate-50"><input name="enable_ai_order_fallback" type="checkbox" ${s.enable_ai_order_fallback ? 'checked' : ''} /> Gemini AI + تعلم أسلوب الموظفين</label>
              <label class="flex items-center gap-2 font-bold p-2 rounded-xl bg-slate-50"><input name="enable_transfers_processing" type="checkbox" ${s.enable_transfers_processing ? 'checked' : ''} /> معالجة التحويلات (Strict Mode)</label>
              <label class="flex items-center gap-2 font-bold p-2 rounded-xl bg-slate-50"><input name="enable_transfers_bot_replies" type="checkbox" ${s.enable_transfers_bot_replies ? 'checked' : ''} /> ردود جروب التحويلات والمنصرف</label>
              <label class="flex items-center gap-2 font-bold p-2 rounded-xl bg-slate-50"><input name="enable_outflows_processing" type="checkbox" ${s.enable_outflows_processing ? 'checked' : ''} /> معالجة جروب المصنع</label>
              <label class="flex items-center gap-2 font-bold p-2 rounded-xl bg-slate-50"><input name="enable_schedule" type="checkbox" ${s.enable_schedule ? 'checked' : ''} /> تفعيل جدول ساعات العمل</label>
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

            <div class="text-xs space-y-1.5">
              <label class="block font-bold text-slate-600">أيام الإجازة الأسبوعية (يُسجل صامتاً بدون ردود):</label>
              <div class="flex flex-wrap gap-1.5">
                ${WEEK_DAYS.map(
                  (d) => `
                  <label class="px-2.5 py-1.5 rounded-xl border text-xs font-bold cursor-pointer flex items-center gap-1.5 ${
                    selectedOffDays.has(d.num) ? 'bg-amber-100 border-amber-400 text-amber-900' : 'bg-slate-50 border-slate-200 text-slate-600'
                  }">
                    <input type="checkbox" name="off_days" value="${d.num}" ${selectedOffDays.has(d.num) ? 'checked' : ''} />
                    <span>${d.label}</span>
                  </label>`
                ).join('')}
              </div>
            </div>

            <div class="text-xs">
              <label class="block font-bold text-slate-600 mb-1">الرصيد الافتتاحي لمحفظة المكتب (ج.م)</label>
              <input name="office_wallet_opening_balance" type="number" step="0.01" value="${Number(s.office_wallet_opening_balance) || 0}"
                class="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono font-bold" />
            </div>

            <div class="grid grid-cols-1 gap-2.5 text-xs">
              <div>
                <label class="block font-bold text-slate-600 mb-1">جروب الطلبيات المستهدف</label>
                ${
                  groups.length > 0
                    ? `<select name="orders_group_id" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold">${buildGroupOptions(s.orders_group_id)}</select>`
                    : `<input name="orders_group_id" type="text" value="${escapeHtml(s.orders_group_id)}" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono" />`
                }
              </div>
              <div>
                <label class="block font-bold text-slate-600 mb-1">جروب التحويلات المستهدف</label>
                ${
                  groups.length > 0
                    ? `<select name="transfers_group_id" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold">${buildGroupOptions(s.transfers_group_id)}</select>`
                    : `<input name="transfers_group_id" type="text" value="${escapeHtml(s.transfers_group_id)}" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono" />`
                }
              </div>
              <div>
                <label class="block font-bold text-slate-600 mb-1">جروب تحويلات المصنع</label>
                ${
                  groups.length > 0
                    ? `<select name="factory_transfers_group_id" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold">${buildGroupOptions(s.factory_transfers_group_id)}</select>`
                    : `<input name="factory_transfers_group_id" type="text" value="${escapeHtml(s.factory_transfers_group_id)}" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono" />`
                }
              </div>
            </div>

            <div class="text-xs">
              <label class="block font-bold text-slate-600 mb-1">مجموعات الموزعين والعملاء التابعين لهم (لرادار التدقيق — سطر لكل موزع بصيغة <code>الموزع: عميل1، عميل2</code>)</label>
              <textarea name="distributor_groups_text" rows="3" class="w-full p-2.5 rounded-xl border border-slate-300 text-xs">${escapeHtml(distText)}</textarea>
            </div>

            <button type="submit" class="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold shadow cursor-pointer">
              <i class="fa-solid fa-floppy-disk"></i> حفظ جميع الإعدادات
            </button>
          </form>

          <div class="space-y-5">
            <div class="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-3 text-xs">
              <h3 class="font-extrabold text-slate-900 text-sm border-b pb-2">🔌 حالة التكاملات السحابية</h3>
              <div class="flex justify-between"><span>Elharamain ERP (قراءة فقط):</span><b>${data.integrations.erp ? '✅ متصل' : '⚠️ غير مضبوط'}</b></div>
              <div class="flex justify-between"><span>Gemini AI (Vision + Few-Shot):</span><b>${data.integrations.gemini ? '✅ مفعّل' : '⚠️ غير مضبوط'}</b></div>
              <div class="flex justify-between"><span>قناة تنبيهات Telegram:</span><b>${data.integrations.telegram ? '✅ مفعّل' : '⚠️ غير مضبوط'}</b></div>
              <div class="flex justify-between"><span>طابور تدقيق الإيصالات الخلفي:</span><b class="font-mono">${statusObj?.queue ? `قيد العمل: ${statusObj.queue.running} | انتظار: ${statusObj.queue.pending}` : 'جاهز'}</b></div>
              <button id="btnTestTelegram" class="w-full py-2.5 rounded-xl bg-sky-600 hover:bg-sky-700 text-white font-bold cursor-pointer">
                <i class="fa-brands fa-telegram"></i> إرسال رسالة اختبار لقناة Telegram
              </button>
            </div>

            <div class="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-3 text-xs">
              <h3 class="font-extrabold text-slate-900 text-sm border-b pb-2">✉️ إرسال رسالة تجريبية عبر البوت</h3>
              <select id="testMsgTarget" class="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold">
                ${buildGroupOptions(s.orders_group_id)}
              </select>
              <textarea id="testMsgBody" rows="2" placeholder="اكتب نص الرسالة التجريبية..." class="w-full p-2.5 rounded-xl border border-slate-300"></textarea>
              <button id="btnSendTestWa" class="w-full py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold cursor-pointer">
                <i class="fa-brands fa-whatsapp"></i> إرسال الآن
              </button>
            </div>

            <div class="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-3 text-xs">
              <h3 class="font-extrabold text-slate-900 text-sm border-b pb-2">📱 ربط وإدارة محرك واتساب</h3>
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

    container.querySelector('#btnQuickSilentToggle')?.addEventListener('click', async () => {
      try {
        const nextVal = !s.enable_bot_replies;
        const res = await workerFetch<{ settings: BotSettingsRecord }>('/api/settings', {
          method: 'POST',
          body: JSON.stringify({ enable_bot_replies: nextVal }),
        });
        showToast(nextVal ? 'تم تفعيل الردود التلقائية 🔊' : 'تم تفعيل الوضع الصامت 🔇', 'success');
        onSettingsSaved?.(res.settings);
        await renderSettingsTab(container, statusObj, onSettingsSaved);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'فشل التبديل', 'error');
      }
    });

    container.querySelector('#btnRefreshGroups')?.addEventListener('click', async () => {
      try {
        showToast('جاري تحديث قائمة جروبات واتساب...', 'info');
        await workerFetch('/api/groups');
        showToast('تم تحديث قائمة الجروبات ✅', 'success');
        await renderSettingsTab(container, statusObj, onSettingsSaved);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'فشل تحديث الجروبات', 'error');
      }
    });

    container.querySelector<HTMLFormElement>('#settingsForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.target as HTMLFormElement;
      const fd = new FormData(form);
      const offDays = fd.getAll('off_days').map((v) => Number(v));

      const distLines = String(fd.get('distributor_groups_text') || '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const distributor_groups = distLines
        .map((line) => {
          const [dist, rest] = line.split(':');
          if (!dist || !rest) return null;
          return {
            distributor: dist.trim(),
            subCustomers: rest
              .split(/[،,]/)
              .map((x) => x.trim())
              .filter(Boolean),
          };
        })
        .filter(Boolean);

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
        off_days: offDays,
        office_wallet_opening_balance: Number(fd.get('office_wallet_opening_balance')) || 0,
        orders_group_id: String(fd.get('orders_group_id') || '').trim(),
        transfers_group_id: String(fd.get('transfers_group_id') || '').trim(),
        factory_transfers_group_id: String(fd.get('factory_transfers_group_id') || '').trim(),
        distributor_groups,
      };
      try {
        const res = await workerFetch<{ settings: BotSettingsRecord }>('/api/settings', {
          method: 'POST',
          body: JSON.stringify(body),
        });
        onSettingsSaved?.(res.settings);
        showToast('تم حفظ جميع الإعدادات في Supabase بنجاح ✅', 'success');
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

    container.querySelector('#btnSendTestWa')?.addEventListener('click', async () => {
      const targetJid = container.querySelector<HTMLSelectElement>('#testMsgTarget')?.value || '';
      const text = container.querySelector<HTMLTextAreaElement>('#testMsgBody')?.value.trim() || '';
      if (!targetJid || !text) return showToast('اختر الجروب واكتب الرسالة أولاً', 'error');
      try {
        const res = await workerFetch<{ message: string }>('/api/bot/test-message', {
          method: 'POST',
          body: JSON.stringify({ targetJid, text }),
        });
        showToast(res.message, 'success');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'فشل الإرسال', 'error');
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
