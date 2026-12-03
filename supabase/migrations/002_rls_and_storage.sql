-- ============================================================================
-- Order & Transfer Tracking Bot V2 (Cloud-Native)
-- Migration 002: Row Level Security (RLS), Private Storage Bucket & Realtime
-- ============================================================================

-- Enable RLS on every table
ALTER TABLE public.bot_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bot_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bot_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bot_pending_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bot_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bot_outflows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bot_cash_office ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bot_receipt_audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bot_monthly_openings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bot_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bot_deleted_msg_ids ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bot_wa_auth ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_sync_cache ENABLE ROW LEVEL SECURITY;

-- ============================================================================
-- Authenticated Dashboard User Policies
-- NOTE: bot_wa_auth intentionally has NO authenticated policy (service_role ONLY!)
-- ============================================================================

-- Helper macro via clean explicit policies per table
DO $$
DECLARE
  tbl TEXT;
  rw_tables TEXT[] := ARRAY[
    'bot_settings',
    'bot_orders',
    'bot_transfers',
    'bot_outflows',
    'bot_cash_office',
    'bot_receipt_audits',
    'bot_monthly_openings',
    'bot_deleted_msg_ids'
  ];
  ro_tables TEXT[] := ARRAY[
    'bot_groups',
    'bot_pending_orders',
    'bot_messages',
    'erp_sync_cache'
  ];
BEGIN
  FOREACH tbl IN ARRAY rw_tables LOOP
    EXECUTE format('DROP POLICY IF EXISTS "auth_rw_%s" ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY "auth_rw_%s" ON public.%I FOR ALL TO authenticated USING (true) WITH CHECK (true)',
      tbl, tbl
    );
  END LOOP;

  FOREACH tbl IN ARRAY ro_tables LOOP
    EXECUTE format('DROP POLICY IF EXISTS "auth_ro_%s" ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY "auth_ro_%s" ON public.%I FOR SELECT TO authenticated USING (true)',
      tbl, tbl
    );
  END LOOP;
END $$;

-- ============================================================================
-- Private Storage Bucket for Receipt Images & PDFs
-- ============================================================================
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'receipts',
  'receipts',
  FALSE,
  15728640, -- 15 MB
  ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "auth_read_receipts" ON storage.objects;
CREATE POLICY "auth_read_receipts"
  ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'receipts');

-- ============================================================================
-- Enable Supabase Realtime on Live Operational Tables
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'bot_orders'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.bot_orders;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'bot_transfers'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.bot_transfers;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'bot_outflows'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.bot_outflows;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'bot_receipt_audits'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.bot_receipt_audits;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'bot_cash_office'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.bot_cash_office;
  END IF;
END $$;
