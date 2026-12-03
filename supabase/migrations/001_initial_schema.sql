-- ============================================================================
-- Order & Transfer Tracking Bot V2 (Cloud-Native)
-- Migration 001: Core Schema, Constraints, Indexes, and Triggers
-- Run this in Supabase SQL Editor on the NEW dedicated Bot Supabase project.
-- ============================================================================

-- Helper trigger function for updated_at
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ============================================================================
-- 1. BOT SETTINGS (Single-row configuration table, zero hardcoded business values)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.bot_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  orders_group_id TEXT NOT NULL DEFAULT '120363321405550414@g.us',
  orders_group_name TEXT NOT NULL DEFAULT 'طلبيات وسط الدلتا',
  transfers_group_id TEXT NOT NULL DEFAULT '120363381121464534@g.us',
  transfers_group_name TEXT NOT NULL DEFAULT 'تحويلات وسط الدلتا',
  factory_transfers_group_id TEXT NOT NULL DEFAULT '120363410111094865@g.us',
  factory_transfers_group_name TEXT NOT NULL DEFAULT 'تحويل فودافون من وسط الدلتا للمصنع',
  enable_orders_processing BOOLEAN NOT NULL DEFAULT TRUE,
  enable_orders_bot_replies BOOLEAN NOT NULL DEFAULT TRUE,
  enable_transfers_processing BOOLEAN NOT NULL DEFAULT TRUE,
  enable_transfers_bot_replies BOOLEAN NOT NULL DEFAULT TRUE,
  strict_transfers_mode BOOLEAN NOT NULL DEFAULT TRUE,
  enable_outflows_processing BOOLEAN NOT NULL DEFAULT TRUE,
  enable_ai_order_fallback BOOLEAN NOT NULL DEFAULT TRUE,
  enable_bot_replies BOOLEAN NOT NULL DEFAULT TRUE,
  enable_schedule BOOLEAN NOT NULL DEFAULT TRUE,
  work_start_time TEXT NOT NULL DEFAULT '07:30',
  work_end_time TEXT NOT NULL DEFAULT '17:30',
  off_days INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
  office_wallet_opening_balance NUMERIC(14, 2) NOT NULL DEFAULT 52317.27,
  office_wallet_opening_date DATE NOT NULL DEFAULT '2026-11-01',
  office_wallet_phones TEXT[] NOT NULL DEFAULT ARRAY['01015013929', '01010632760'],
  accounts JSONB NOT NULL DEFAULT '{
    "adel": {
      "name": "أ/ محمد عادل",
      "phones": ["01007700721", "01019800238"],
      "hasInsta": true,
      "hasWallet": true
    },
    "abuElEzz": {
      "name": "أ/ محمد أبو العز",
      "phones": ["01099009123"],
      "hasInsta": true,
      "hasWallet": true
    }
  }'::JSONB,
  distributor_groups JSONB NOT NULL DEFAULT '[
    {
      "distributor": "احمد عادل النمر",
      "subCustomers": [
        "وليد هندي",
        "حسام صبري",
        "الحاج اسماعيل محمد",
        "اسماعيل محمد",
        "محمد يحيى",
        "محمد يحيي",
        "محمود صبري",
        "عبد الحميد عايد",
        "عبدالحميد عايد"
      ]
    }
  ]'::JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.bot_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

DROP TRIGGER IF EXISTS trg_bot_settings_updated_at ON public.bot_settings;
CREATE TRIGGER trg_bot_settings_updated_at
  BEFORE UPDATE ON public.bot_settings
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 2. WHATSAPP GROUPS DIRECTORY
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.bot_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  unread_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- 3. ORDERS (طلبيات وسط الدلتا)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.bot_orders (
  id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  message_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  message_date TEXT NOT NULL DEFAULT '',
  message_time TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'قيد التشغيل',
  sender TEXT NOT NULL DEFAULT '',
  sender_name TEXT NOT NULL DEFAULT '',
  group_id TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL DEFAULT 'طلبيات وسط الدلتا',
  customer_name TEXT NOT NULL DEFAULT '',
  shop_name TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  order_date TEXT NOT NULL DEFAULT '',
  items JSONB NOT NULL DEFAULT '[]'::JSONB,
  weight TEXT NOT NULL DEFAULT '',
  texture TEXT NOT NULL DEFAULT '',
  gifts JSONB NOT NULL DEFAULT '[]'::JSONB,
  shipping_notes JSONB NOT NULL DEFAULT '[]'::JSONB,
  notes JSONB NOT NULL DEFAULT '[]'::JSONB,
  collection_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  raw_part1 TEXT NOT NULL DEFAULT '',
  raw_part2 TEXT NOT NULL DEFAULT '',
  part1_msg_id TEXT,
  part2_msg_id TEXT,
  is_complete BOOLEAN NOT NULL DEFAULT FALSE,
  needs_review BOOLEAN NOT NULL DEFAULT FALSE,
  ai_parsed BOOLEAN NOT NULL DEFAULT FALSE,
  ai_confidence NUMERIC(4, 3),
  is_edited BOOLEAN NOT NULL DEFAULT FALSE,
  edited_at TEXT,
  edit_history JSONB NOT NULL DEFAULT '[]'::JSONB
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_bot_orders_part1_msg_id
  ON public.bot_orders (part1_msg_id) WHERE part1_msg_id IS NOT NULL AND part1_msg_id <> '';
CREATE INDEX IF NOT EXISTS idx_bot_orders_part2_msg_id
  ON public.bot_orders (part2_msg_id) WHERE part2_msg_id IS NOT NULL AND part2_msg_id <> '';
CREATE INDEX IF NOT EXISTS idx_bot_orders_message_ts ON public.bot_orders (message_ts DESC);
CREATE INDEX IF NOT EXISTS idx_bot_orders_status ON public.bot_orders (status);
CREATE INDEX IF NOT EXISTS idx_bot_orders_sender ON public.bot_orders (sender);
CREATE INDEX IF NOT EXISTS idx_bot_orders_customer_name ON public.bot_orders (customer_name);

DROP TRIGGER IF EXISTS trg_bot_orders_updated_at ON public.bot_orders;
CREATE TRIGGER trg_bot_orders_updated_at
  BEFORE UPDATE ON public.bot_orders
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 4. PENDING PART-1 ORDERS (Persisted in DB so restarts never lose Part 1)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.bot_pending_orders (
  part1_msg_id TEXT PRIMARY KEY,
  sender TEXT NOT NULL,
  sender_name TEXT NOT NULL DEFAULT '',
  group_id TEXT NOT NULL,
  group_name TEXT NOT NULL DEFAULT '',
  message_ts TIMESTAMPTZ NOT NULL,
  message_date TEXT NOT NULL DEFAULT '',
  message_time TEXT NOT NULL DEFAULT '',
  parsed_data JSONB NOT NULL,
  is_history BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bot_pending_orders_sender ON public.bot_pending_orders (sender, message_ts DESC);
CREATE INDEX IF NOT EXISTS idx_bot_pending_orders_expires ON public.bot_pending_orders (expires_at);

-- ============================================================================
-- 5. TRANSFERS (التحويلات الواردة - تحويلات وسط الدلتا)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.bot_transfers (
  id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  message_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  message_date TEXT NOT NULL DEFAULT '',
  message_time TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'معتمد',
  needs_review BOOLEAN NOT NULL DEFAULT FALSE,
  sender TEXT NOT NULL DEFAULT '',
  sender_name TEXT NOT NULL DEFAULT '',
  group_id TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL DEFAULT 'تحويلات وسط الدلتا',
  customer_name TEXT NOT NULL DEFAULT '',
  amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
  method TEXT NOT NULL DEFAULT 'فودافون كاش',
  method_key TEXT NOT NULL DEFAULT '',
  recipient TEXT NOT NULL DEFAULT 'محفظة المكتب',
  account_type TEXT NOT NULL DEFAULT 'فرع',
  channel TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL DEFAULT '',
  raw_text TEXT NOT NULL DEFAULT '',
  whatsapp_msg_id TEXT,
  has_media BOOLEAN NOT NULL DEFAULT FALSE,
  notes JSONB NOT NULL DEFAULT '[]'::JSONB,
  is_edited BOOLEAN NOT NULL DEFAULT FALSE,
  edited_at TEXT,
  edit_history JSONB NOT NULL DEFAULT '[]'::JSONB
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_bot_transfers_msg_id
  ON public.bot_transfers (whatsapp_msg_id) WHERE whatsapp_msg_id IS NOT NULL AND whatsapp_msg_id <> '';
CREATE INDEX IF NOT EXISTS idx_bot_transfers_message_ts ON public.bot_transfers (message_ts DESC);
CREATE INDEX IF NOT EXISTS idx_bot_transfers_customer_name ON public.bot_transfers (customer_name);

DROP TRIGGER IF EXISTS trg_bot_transfers_updated_at ON public.bot_transfers;
CREATE TRIGGER trg_bot_transfers_updated_at
  BEFORE UPDATE ON public.bot_transfers
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 6. OUTFLOWS & EXPENSES (المنصرف للمصنع والإكراميات)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.bot_outflows (
  id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  message_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  date TEXT NOT NULL DEFAULT '',
  time TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'تحويل فودافون كاش للمصنع',
  beneficiary TEXT NOT NULL DEFAULT 'المصنع',
  amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
  method TEXT NOT NULL DEFAULT '',
  method_key TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL DEFAULT 'محفظة كاش المكتب (01015013929 / 01010632760)',
  sender TEXT NOT NULL DEFAULT 'إدخال يدوي',
  whatsapp_msg_id TEXT,
  has_receipt BOOLEAN NOT NULL DEFAULT FALSE,
  notes TEXT NOT NULL DEFAULT '',
  is_edited BOOLEAN NOT NULL DEFAULT FALSE,
  edited_at TEXT,
  edit_history JSONB NOT NULL DEFAULT '[]'::JSONB
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_bot_outflows_msg_id
  ON public.bot_outflows (whatsapp_msg_id) WHERE whatsapp_msg_id IS NOT NULL AND whatsapp_msg_id <> '';
CREATE INDEX IF NOT EXISTS idx_bot_outflows_message_ts ON public.bot_outflows (message_ts DESC);

DROP TRIGGER IF EXISTS trg_bot_outflows_updated_at ON public.bot_outflows;
CREATE TRIGGER trg_bot_outflows_updated_at
  BEFORE UPDATE ON public.bot_outflows
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 7. CASH OFFICE (خزينة المكتب - بدلاً من الملف الثابت وlocalStorage)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.bot_cash_office (
  id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  message_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  date TEXT NOT NULL DEFAULT '',
  time TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'نقدي المكتب (خزينة الكاش)',
  amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  sender TEXT NOT NULL DEFAULT '',
  has_receipt BOOLEAN NOT NULL DEFAULT FALSE,
  notes TEXT NOT NULL DEFAULT ''
);

DROP TRIGGER IF EXISTS trg_bot_cash_office_updated_at ON public.bot_cash_office;
CREATE TRIGGER trg_bot_cash_office_updated_at
  BEFORE UPDATE ON public.bot_cash_office
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 8. GEMINI VISION RECEIPT AUDITS (تدقيق الإيصالات السحابي)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.bot_receipt_audits (
  id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  whatsapp_msg_id TEXT,
  linked_record_id TEXT NOT NULL DEFAULT '',
  linked_record_type TEXT NOT NULL DEFAULT '', -- transfer | outflow | bare_image | blind_scan | manual_test
  date TEXT NOT NULL DEFAULT '',
  time TEXT NOT NULL DEFAULT '',
  sender_name TEXT NOT NULL DEFAULT '',
  storage_path TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
  reference_number TEXT NOT NULL DEFAULT '',
  text_data JSONB NOT NULL DEFAULT '{}'::JSONB,
  vision JSONB NOT NULL DEFAULT '{}'::JSONB,
  audit_status TEXT NOT NULL DEFAULT 'pending', -- matched | mismatch | duplicate | bare_extracted | not_receipt | review
  issues JSONB NOT NULL DEFAULT '[]'::JSONB,
  resolved BOOLEAN NOT NULL DEFAULT FALSE,
  resolved_note TEXT NOT NULL DEFAULT ''
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_bot_receipt_audits_msg_id
  ON public.bot_receipt_audits (whatsapp_msg_id) WHERE whatsapp_msg_id IS NOT NULL AND whatsapp_msg_id <> '';
CREATE INDEX IF NOT EXISTS idx_bot_receipt_audits_ref
  ON public.bot_receipt_audits (reference_number) WHERE reference_number <> '';
CREATE INDEX IF NOT EXISTS idx_bot_receipt_audits_created ON public.bot_receipt_audits (created_at DESC);

DROP TRIGGER IF EXISTS trg_bot_receipt_audits_updated_at ON public.bot_receipt_audits;
CREATE TRIGGER trg_bot_receipt_audits_updated_at
  BEFORE UPDATE ON public.bot_receipt_audits
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 9. DYNAMIC MONTHLY OPENING BALANCES (أرصدة أول المدة لأي شهر YYYY-MM)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.bot_monthly_openings (
  period_ym TEXT PRIMARY KEY, -- e.g. '2026-12', '2027-01'
  locked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  erp_last_sync_at TIMESTAMPTZ,
  balances JSONB NOT NULL DEFAULT '{}'::JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_bot_monthly_openings_updated_at ON public.bot_monthly_openings;
CREATE TRIGGER trg_bot_monthly_openings_updated_at
  BEFORE UPDATE ON public.bot_monthly_openings
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 10. RAW MESSAGES LOG & DELETED MESSAGE IDS (Anti-reimport guard)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.bot_messages (
  id TEXT PRIMARY KEY,
  message_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sender TEXT NOT NULL DEFAULT '',
  sender_name TEXT NOT NULL DEFAULT '',
  from_me BOOLEAN NOT NULL DEFAULT FALSE,
  group_id TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  has_media BOOLEAN NOT NULL DEFAULT FALSE,
  is_edited BOOLEAN NOT NULL DEFAULT FALSE,
  edited_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_bot_messages_group_ts ON public.bot_messages (group_id, message_ts DESC);

CREATE TABLE IF NOT EXISTS public.bot_deleted_msg_ids (
  msg_id TEXT PRIMARY KEY,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- 11. BAILEYS WHATSAPP AUTH STATE (Cloud-persisted session, service_role ONLY!)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.bot_wa_auth (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- 12. READ-ONLY ERP SYNC CACHE (Synced from Elharamain ERP via GET only)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.erp_sync_cache (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  last_sync_at TIMESTAMPTZ,
  customers JSONB NOT NULL DEFAULT '[]'::JSONB,
  products JSONB NOT NULL DEFAULT '[]'::JSONB,
  in_progress_invoices JSONB NOT NULL DEFAULT '[]'::JSONB,
  recent_invoices JSONB NOT NULL DEFAULT '[]'::JSONB,
  collections JSONB NOT NULL DEFAULT '[]'::JSONB,
  wallet_ledger JSONB NOT NULL DEFAULT '[]'::JSONB,
  factory_payments JSONB NOT NULL DEFAULT '[]'::JSONB,
  office_payments JSONB NOT NULL DEFAULT '[]'::JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.erp_sync_cache (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

DROP TRIGGER IF EXISTS trg_erp_sync_cache_updated_at ON public.erp_sync_cache;
CREATE TRIGGER trg_erp_sync_cache_updated_at
  BEFORE UPDATE ON public.erp_sync_cache
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
