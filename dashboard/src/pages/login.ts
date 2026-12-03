import { getSupabase, isDashboardConfigured } from '../lib/supabase';
import { escapeHtml } from '../lib/utils';

export function renderLoginPage(container: HTMLElement, onSuccess: () => void): void {
  if (!isDashboardConfigured()) {
    container.innerHTML = `
      <div class="min-h-screen flex items-center justify-center p-6 bg-slate-900">
        <div class="max-w-lg w-full bg-white rounded-3xl p-8 shadow-2xl space-y-4 text-right">
          <div class="w-12 h-12 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center text-2xl">
            <i class="fa-solid fa-wrench"></i>
          </div>
          <h1 class="text-xl font-extrabold text-slate-900">متغيرات البيئة غير مضبوطة بعد</h1>
          <p class="text-sm text-slate-600 leading-relaxed">
            يرجى إضافة المتغيرات التالية في إعدادات <b>Cloudflare (Variables and secrets)</b> أو في ملف <code>dashboard/.env</code> للتشغيل المحلي:
          </p>
          <pre dir="ltr" class="bg-slate-900 text-emerald-400 p-4 rounded-xl text-xs overflow-x-auto">VITE_SUPABASE_URL=https://YOUR_PROJECT.supabase.co
VITE_SUPABASE_ANON_KEY=your_anon_key
VITE_WORKER_API_URL=https://your-worker-url</pre>
        </div>
      </div>`;
    return;
  }

  container.innerHTML = `
    <div class="min-h-screen flex items-center justify-center p-4 bg-gradient-to-br from-slate-900 via-slate-800 to-emerald-950">
      <div class="w-full max-w-md bg-white rounded-3xl shadow-2xl p-8 space-y-6">
        <div class="text-center space-y-2">
          <div class="w-14 h-14 mx-auto rounded-2xl bg-emerald-600 text-white flex items-center justify-center text-2xl shadow-lg">
            <i class="fa-brands fa-whatsapp"></i>
          </div>
          <h1 class="text-xl font-extrabold text-slate-900">بوابة متابعة الطلبيات والتحويلات V2</h1>
          <p class="text-xs text-slate-500">نظام سحابي محمي — سجّل الدخول بحساب Supabase الخاص بك</p>
        </div>

        <form id="loginForm" class="space-y-4">
          <div>
            <label class="block text-xs font-bold text-slate-700 mb-1">البريد الإلكتروني</label>
            <input id="loginEmail" type="email" required autocomplete="username"
              class="w-full px-4 py-2.5 rounded-xl border border-slate-300 bg-slate-50 text-sm outline-none focus:border-emerald-600 focus:bg-white"
              placeholder="admin@example.com" />
          </div>
          <div>
            <label class="block text-xs font-bold text-slate-700 mb-1">كلمة المرور</label>
            <input id="loginPassword" type="password" required autocomplete="current-password"
              class="w-full px-4 py-2.5 rounded-xl border border-slate-300 bg-slate-50 text-sm outline-none focus:border-emerald-600 focus:bg-white"
              placeholder="••••••••" />
          </div>
          <div id="loginError" class="hidden p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold"></div>
          <button id="loginSubmitBtn" type="submit"
            class="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm shadow transition flex items-center justify-center gap-2 cursor-pointer">
            <i class="fa-solid fa-right-to-bracket"></i>
            <span>تسجيل الدخول</span>
          </button>
        </form>
      </div>
    </div>`;

  const form = container.querySelector<HTMLFormElement>('#loginForm')!;
  const errBox = container.querySelector<HTMLDivElement>('#loginError')!;
  const submitBtn = container.querySelector<HTMLButtonElement>('#loginSubmitBtn')!;

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.classList.add('hidden');
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> <span>جاري التحقق...</span>';

    try {
      const email = (container.querySelector<HTMLInputElement>('#loginEmail')!.value || '').trim();
      const password = container.querySelector<HTMLInputElement>('#loginPassword')!.value || '';
      const { error } = await getSupabase().auth.signInWithPassword({ email, password });
      if (error) throw error;
      onSuccess();
    } catch (err) {
      errBox.textContent = escapeHtml(err instanceof Error ? err.message : 'بيانات الدخول غير صحيحة');
      errBox.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
      submitBtn.innerHTML = '<i class="fa-solid fa-right-to-bracket"></i> <span>تسجيل الدخول</span>';
    }
  });
}
