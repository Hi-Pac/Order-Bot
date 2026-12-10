export interface DistributorGroup {
  distributor: string;
  subCustomers: string[];
}

export interface BotSettings {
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
  off_days: number[];
  office_wallet_opening_balance: number;
  office_wallet_opening_date: string;
  office_wallet_phones: string[];
  accounts: Record<string, { name: string; phones: string[]; hasInsta?: boolean; hasWallet?: boolean }>;
  distributor_groups: DistributorGroup[];
  updated_at?: string;
}

export interface OrderItem {
  quantity: number;
  description: string;
  raw: string;
  weight?: string;
  unitType?: 'bag' | 'bucket' | 'gallon' | 'jumbo' | 'carton' | 'piece' | 'kg';
}

export interface BotOrder {
  id: string;
  created_at?: string;
  updated_at?: string;
  message_ts: string;
  message_date: string;
  message_time: string;
  status: string;
  sender: string;
  sender_name: string;
  group_id: string;
  group_name: string;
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
  part1_msg_id: string | null;
  part2_msg_id: string | null;
  is_complete: boolean;
  needs_review: boolean;
  ai_parsed: boolean;
  ai_confidence: number | null;
  is_edited: boolean;
  edited_at: string | null;
  edit_history: Array<{ time: string; new: string }>;
}

export interface BotTransfer {
  id: string;
  created_at?: string;
  updated_at?: string;
  message_ts: string;
  message_date: string;
  message_time: string;
  status: string;
  needs_review: boolean;
  sender: string;
  sender_name: string;
  group_id: string;
  group_name: string;
  customer_name: string;
  amount: number;
  method: string;
  method_key: string;
  recipient: string;
  account_type: string;
  channel: string;
  purpose: string;
  raw_text: string;
  whatsapp_msg_id: string | null;
  has_media: boolean;
  notes: string[];
  is_edited: boolean;
  edited_at: string | null;
  edit_history: Array<{ time: string; new: string }>;
}

export interface BotOutflow {
  id: string;
  created_at?: string;
  updated_at?: string;
  message_ts: string;
  date: string;
  time: string;
  type: string;
  beneficiary: string;
  amount: number;
  method: string;
  method_key: string;
  channel: string;
  sender: string;
  whatsapp_msg_id: string | null;
  has_receipt: boolean;
  notes: string;
  is_edited: boolean;
  edited_at: string | null;
  edit_history: Array<{ time: string; new: string }>;
}

export interface ReceiptVisionResult {
  isReceipt: boolean;
  receiptType: string;
  direction: string;
  amount: number;
  currency: string;
  referenceNumber: string;
  receiptDateTime: string;
  senderAccount: string;
  recipientAccount: string;
  detectedChannel: string;
  detectedMethod: string;
  confidence: number;
  summary: string;
}

export interface BotReceiptAudit {
  id: string;
  created_at?: string;
  updated_at?: string;
  whatsapp_msg_id: string | null;
  linked_record_id: string;
  linked_record_type: string;
  date: string;
  time: string;
  sender_name: string;
  storage_path: string;
  mime_type: string;
  reference_number: string;
  text_data: Record<string, unknown>;
  vision: Partial<ReceiptVisionResult>;
  audit_status: string;
  issues: string[];
  resolved: boolean;
  resolved_note: string;
}

export interface ErpCustomer {
  id: string;
  name: string;
  phone?: string | null;
  address?: string | null;
  opening_balance?: number | null;
  current_balance?: number | null;
  discount_rate?: number | null;
}

export interface ErpInvoice {
  id: string;
  serial?: string | null;
  date: string;
  customer_id?: string | null;
  customer_name?: string | null;
  sales_rep?: string | null;
  created_by?: string | null;
  gross_amount?: number | null;
  discount_amount?: number | null;
  net_amount?: number | null;
  delivery_status?: string | null;
  status?: string | null;
}

export interface ErpCollection {
  id: string;
  date: string;
  customer_id?: string | null;
  customer_name?: string | null;
  invoice_serial?: string | null;
  amount?: number | null;
  method?: string | null;
  employee?: string | null;
  notes?: string | null;
}

export interface ErpWalletEntry {
  id: string;
  date: string;
  direction: string;
  category?: string | null;
  counterparty?: string | null;
  invoice_serial?: string | null;
  amount?: number | null;
  method?: string | null;
  balance?: number | null;
  notes?: string | null;
}

export interface ErpFactoryPayment {
  id: string;
  date: string;
  amount?: number | null;
  method?: string | null;
  reference?: string | null;
  notes?: string | null;
}

export interface ErpReturn {
  id: string;
  date: string;
  customer_id?: string | null;
  customer_name?: string | null;
  amount?: number | null;
  invoice_serial?: string | null;
  reason?: string | null;
}

export interface CustomerAliasEntry {
  erpId: string | null;
  erpName: string;
  rawBotName: string;
  createdAt: string;
}

export interface AuditResolutionEntry {
  key: string;
  note: string;
  resolvedAt: string;
}

export interface AuditDismissedEntry {
  key: string;
  note: string;
  dismissedAt: string;
  dismissedBy: string;
}

export type ArbitrationVerdict = 'erp_wins' | 'bot_wins' | 'justified_exception';
export type ArbitrationDomain = 'order' | 'transfer' | 'outflow';
export type ArbitrationFaultSource = 'erp' | 'bot' | 'none';

export interface ArbitrationDecisionRecord {
  id: string;
  decidedAt: string;
  decidedBy: string;
  decidedBySource: 'erp' | 'bot';
  auditKey: string;
  domain: ArbitrationDomain;
  discrepancyType: string;
  verdict: ArbitrationVerdict;
  faultSource: ArbitrationFaultSource;
  actionTaken: string;
  customerName: string;
  botId: string;
  erpId: string;
  botAmount: number | null;
  erpAmount: number | null;
  responsibleStaff: string;
  note: string;
}

export interface StaffErrorMetric {
  staffName: string;
  totalErrors: number;
  missingInErp: number;
  missingInBot: number;
  amountMismatch: number;
  channelMismatch: number;
  other: number;
}

export interface ArbitrationScorecard {
  totalMatched: number;
  totalDiscrepancies: number;
  matchRatePct: number;
  totalArbitrated: number;
  erpWinsCount: number;
  botWinsCount: number;
  justifiedCount: number;
  dismissedCount?: number;
  erpAccuracyPct: number;
  botAccuracyPct: number;
  staffErrorBreakdown: StaffErrorMetric[];
}

export interface SmartAuditCustomRule {
  id: string;
  createdAt: string;
  ruleType: 'free_keyword' | 'customer_tolerance' | 'customer_exempt' | 'ignore_counterparty' | 'note';
  pattern: string;
  toleranceEgp?: number;
  note: string;
}

export interface SmartAuditRules {
  amountToleranceEgp: number;
  autoExemptFreeOrders: boolean;
  freeOrderKeywords: string[];
  autoMatchDeposits: boolean;
  depositLookbackDays: number;
  depositLookaheadDays: number;
  ignoreStatusOnlyMismatch: boolean;
  ignoredCounterparties?: string[];
  dailyDigestEnabled: boolean;
  dailyDigestHourCairo: number;
  customRules: SmartAuditCustomRule[];
}

export interface ErpSyncCache {
  last_sync_at: string | null;
  customers: ErpCustomer[];
  products: Record<string, unknown>[];
  in_progress_invoices: ErpInvoice[];
  recent_invoices: ErpInvoice[];
  collections: ErpCollection[];
  wallet_ledger: ErpWalletEntry[];
  factory_payments: ErpFactoryPayment[];
  office_payments: Record<string, unknown>[];
  returns?: ErpReturn[];
}
