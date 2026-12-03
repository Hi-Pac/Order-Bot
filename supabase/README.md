# تجهيز مشروع Supabase الجديد (Order & Transfer Bot V2)

اتبع الخطوات التالية بعد إنشاء المشروع الجديد على [supabase.com](https://supabase.com):

## 1. تشغيل ملفات الهجرة (SQL Migrations)
1. افتح **SQL Editor** في لوحة تحكم مشروع Supabase الجديد.
2. افتح الملف `supabase/migrations/001_initial_schema.sql` وانسخ محتواه بالكامل واضغط **Run**.
3. افتح الملف `supabase/migrations/002_rls_and_storage.sql` وانسخ محتواه بالكامل واضغط **Run**.

## 2. إنشاء حساب دخول للوحة التحكم (Authentication)
1. من القائمة الجانبية افتح **Authentication → Users**.
2. اضغط **Add user → Create new user**.
3. أدخل بريدك الإلكتروني وكلمة مرور قوية وفعّل **Auto Confirm User** ثم اضغط **Create user**.
4. *(يوصى بتعطيل التسجيل العام: Authentication → Sign In / Providers → Email → أوقف Confirm/Signup أو عطّل Allow new users to sign up حتى لا يستطيع أي شخص إنشاء حساب).*

## 3. نسخ مفاتيح الاتصال
من **Project Settings → API** انسخ القيم التالية:
- **Project URL** ← `BOT_SUPABASE_URL` (للـ Worker) و `VITE_SUPABASE_URL` (لـ Cloudflare)
- **anon / public key** ← `VITE_SUPABASE_ANON_KEY` (لـ Cloudflare)
- **service_role key (سري)** ← `BOT_SUPABASE_SERVICE_ROLE_KEY` (للـ Worker فقط — لا تضعه في الواجهة أبداً!)
