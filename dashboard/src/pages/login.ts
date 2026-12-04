import { getSupabase, isDashboardConfigured } from '../lib/supabase';
import { escapeHtml } from '../lib/utils';

export function renderLoginPage(container: HTMLElement, onSuccess: () => void): void {
  if (!isDashboardConfigured()) {
    container.innerHTML = `
      <div class="min-h-screen flex items-center justify-center p-6 bg-slate-950">
        <div class="max-w-lg w-full bg-white rounded-3xl p-8 shadow-2xl space-y-4 text-right">
          <img src="/icon-192.png" alt="Logo" class="w-16 h-16 rounded-2xl shadow-lg" />
          <h1 class="text-xl font-extrabold text-slate-900">متغيرات البيئة غير مضبوطة بعد</h1>
          <p class="text-sm text-slate-600 leading-relaxed">
            يرجى إضافة المتغيرات التالية في إعدادات <b>Cloudflare (Variables and secrets)</b>:
          </p>
          <pre dir="ltr" class="bg-slate-900 text-emerald-400 p-4 rounded-xl text-xs overflow-x-auto">VITE_SUPABASE_URL=https://YOUR_PROJECT.supabase.co
VITE_SUPABASE_ANON_KEY=your_anon_key
VITE_WORKER_API_URL=https://92-5-19-52.sslip.io</pre>
        </div>
      </div>`;
    return;
  }

  container.innerHTML = `
    <div class="min-h-screen flex items-center justify-center p-4 relative overflow-hidden"
      style="background: radial-gradient(circle at 20% 20%, #065f46 0%, #0b1726 55%, #050a12 100%);">
      <div class="w-full max-w-md bg-white/95 backdrop-blur-xl rounded-3xl shadow-2xl border border-white/20 p-8 space-y-6 animate-fade-in">
        <div class="text-center space-y-2.5">
          <img src="/icon-192.png" alt="بوابة الحرمين" class="w-20 h-20 mx-auto rounded-2xl shadow-xl" />
          <h1 class="text-xl font-black text-slate-900">بوابة الحرمين — وسط الدلتا</h1>
          <p class="text-xs text-slate-500">نظام إدارة الطلبيات والتحويلات المالية والتدقيق الذكي V2</p>
        </div>

        <form id="loginForm" class="space-y-4">
          <div>
            <label class="block text-xs font-bold text-slate-700 mb-1">البريد الإلكتروني</label>
            <input id="loginEmail" type="email" required autocomplete="username"
              class="w-full px-4 py-3 rounded-xl border border-slate-300 bg-slate-50 text-sm outline-none focus:border-emerald-600 focus:bg-white transition"
              placeholder="admin@example.com" />
          </div>
          <div>
            <label class="block text-xs font-bold text-slate-700 mb-1">كلمة المرور</label>
            <input id="loginPassword" type="password" required autocomplete="current-password"
              class="w-full px-4 py-3 rounded-xl border border-slate-300 bg-slate-50 text-sm outline-none focus:border-emerald-600 focus:bg-white transition"
              placeholder="••••••••" />
          </div>
          <div id="loginError" class="hidden p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold"></div>
          <button id="loginSubmitBtn" type="submit"
            class="w-full py-3 rounded-xl bg-gradient-to-l from-emerald-600 to-teal-700 hover:from-emerald-700 hover:to-teal-800 text-white font-extrabold text-sm shadow-lg transition flex items-center justify-center gap-2 cursor-pointer">
            <i class="fa-solid fa-shield-halved"></i>
            <span>تسجيل الدخول الآمن</span>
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
      submitBtn.innerHTML = '<i class="fa-solid fa-shield-halved"></i> <span>تسجيل الدخول الآمن</span>';
    }
  });
}
