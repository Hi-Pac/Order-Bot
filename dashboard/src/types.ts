export interface OrderItem {
  quantity: number;
  description: string;
  raw: string;
}

export interface OrderRecord {
  id: string;
  message_ts: string;
  message_date: string;
  message_time: string;
  status: string;
  sender: string;
  sender_name: string;
  customer_name: string;
  shop_name: string;
  phone: string;
  address: string;
  order_date: string;
  items: OrderItem[];
  weight: string;
  texture: string;
  gifts: string[];
  shipping_notes: string[];
  notes: string[];
  collection_amount: number;
  raw_part1: string;
  raw_part2: string;
  part1_msg_id?: string | null;
  part2_msg_id?: string | null;
  is_complete: boolean;
  needs_review: boolean;
  ai_parsed: boolean;
  ai_confidence: number | null;
  is_edited: boolean;
  edited_at: string | null;
}

export interface TransferRecord {
  id: string;
  message_ts: string;
  message_date: string;
  message_time: string;
  status: string;
  needs_review: boolean;
  sender_name: string;
  customer_name: string;
  amount: number;
  method: string;
  method_key?: string;
  recipient: string;
  account_type?: string;
  channel: string;
  purpose: string;
  raw_text: string;
  whatsapp_msg_id?: string | null;
  has_media: boolean;
  is_edited: boolean;
  edited_at: string | null;
}

export interface OutflowRecord {
  id: string;
  message_ts: string;
  date: string;
  time: string;
  type: string;
  beneficiary: string;
  amount: number;
  method: string;
  method_key?: string;
  channel: string;
  sender: string;
  whatsapp_msg_id?: string | null;
  has_receipt: boolean;
  notes: string;
  is_edited: boolean;
}

export interface CashOfficeRecord {
  id: string;
  message_ts: string;
  date: string;
  time: string;
  type: string;
  amount: number;
  sender: string;
  notes: string;
}

export interface ReceiptAuditRecord {
  id: string;
  created_at: string;
  linked_record_id: string;
  linked_record_type: string;
  date: string;
  time: string;
  sender_name: string;
  storage_path: string;
  mime_type: string;
  reference_number: string;
  text_data: { amount?: number; method?: string; recipient?: string; channel?: string };
  vision: {
    amount?: number;
    detectedMethod?: string;
    detectedChannel?: string;
    referenceNumber?: string;
    summary?: string;
  };
  audit_status: string;
  issues: string[];
  resolved: boolean;
  resolved_note: string;
}

export interface BotSettingsRecord {
  id: number;
  orders_group_id: string;
  orders_group_name: string;
  transfers_group_id: string;
  transfers_group_name: string;
  factory_transfers_group_id: string;
  factory_transfers_group_name: string;
  enable_orders_processing: boolean;
  enable_orders_bot_replies: boolean;
  enable_transfers_processing: boolean;
  enable_transfers_bot_replies: boolean;
  strict_transfers_mode: boolean;
  enable_outflows_processing: boolean;
  enable_ai_order_fallback: boolean;
  enable_bot_replies: boolean;
  enable_schedule: boolean;
  work_start_time: string;
  work_end_time: string;
  off_days?: number[];
  office_wallet_opening_balance: number;
  office_wallet_opening_date?: string;
  distributor_groups: Array<{ distributor: string; subCustomers: string[] }>;
}

export interface BotStatusResponse {
  status: string;
  qrDataUrl: string | null;
  userProfile: { id?: string; name?: string } | null;
  lastError?: string;
  queue?: { pending: number; running: number };
  integrations?: {
    supabase: boolean;
    erp: boolean;
    gemini: boolean;
    telegram: boolean;
  };
}
