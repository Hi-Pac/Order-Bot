import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { env, isBotSupabaseConfigured } from '../config/env';
import { BotSettings } from '../types/models';
import { logger } from './logger';

let client: SupabaseClient | null = null;

export function getBotSupabase(): SupabaseClient {
  if (!isBotSupabaseConfigured()) {
    throw new Error('BOT_SUPABASE_URL and BOT_SUPABASE_SERVICE_ROLE_KEY must be set in .env');
  }
  if (!client) {
    client = createClient(env.BOT_SUPABASE_URL, env.BOT_SUPABASE_SERVICE_ROLE_KEY, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
  }
  return client;
}

export const DEFAULT_BOT_SETTINGS: BotSettings = {
  id: 1,
  orders_group_id: '120363321405550414@g.us',
  orders_group_name: 'طلبيات وسط الدلتا',
  transfers_group_id: '120363381121464534@g.us',
  transfers_group_name: 'تحويلات وسط الدلتا',
  factory_transfers_group_id: '120363410111094865@g.us',
  factory_transfers_group_name: 'تحويل فودافون من وسط الدلتا للمصنع',
  enable_orders_processing: true,
  enable_orders_bot_replies: true,
  enable_transfers_processing: true,
  enable_transfers_bot_replies: true,
  strict_transfers_mode: true,
  enable_outflows_processing: true,
  enable_ai_order_fallback: true,
  enable_bot_replies: true,
  enable_schedule: true,
  work_start_time: '07:30',
  work_end_time: '17:30',
  off_days: [],
  office_wallet_opening_balance: 52317.27,
  office_wallet_opening_date: '2026-11-01',
  office_wallet_phones: ['01015013929', '01010632760'],
  accounts: {
    adel: {
      name: 'أ/ محمد عادل',
      phones: ['01007700721', '01019800238'],
      hasInsta: true,
      hasWallet: true,
    },
    abuElEzz: {
      name: 'أ/ محمد أبو العز',
      phones: ['01099009123'],
      hasInsta: true,
      hasWallet: true,
    },
  },
  distributor_groups: [
    {
      distributor: 'احمد عادل النمر',
      subCustomers: [
        'وليد هندي',
        'حسام صبري',
        'الحاج اسماعيل محمد',
        'اسماعيل محمد',
        'محمد يحيى',
        'محمد يحيي',
        'محمود صبري',
        'عبد الحميد عايد',
        'عبدالحميد عايد',
      ],
    },
  ],
};

let settingsCache: { data: BotSettings; loadedAt: number } | null = null;
const SETTINGS_TTL_MS = 15_000;

export async function getSettings(forceRefresh = false): Promise<BotSettings> {
  if (!forceRefresh && settingsCache && Date.now() - settingsCache.loadedAt < SETTINGS_TTL_MS) {
    return settingsCache.data;
  }
  if (!isBotSupabaseConfigured()) {
    return DEFAULT_BOT_SETTINGS;
  }
  try {
    const sb = getBotSupabase();
    const { data, error } = await sb.from('bot_settings').select('*').eq('id', 1).maybeSingle();
    if (error) throw error;
    const merged: BotSettings = {
      ...DEFAULT_BOT_SETTINGS,
      ...(data || {}),
      office_wallet_opening_balance: Number(
        data?.office_wallet_opening_balance ?? DEFAULT_BOT_SETTINGS.office_wallet_opening_balance
      ),
    };
    settingsCache = { data: merged, loadedAt: Date.now() };
    return merged;
  } catch (err) {
    logger.warn({ err }, 'Failed loading bot_settings from Supabase; using cached/default settings');
    return settingsCache?.data ?? DEFAULT_BOT_SETTINGS;
  }
}

export async function saveSettings(patch: Partial<BotSettings>): Promise<BotSettings> {
  const sb = getBotSupabase();
  const payload = { ...patch, id: 1 };
  const { data, error } = await sb
    .from('bot_settings')
    .upsert(payload, { onConflict: 'id' })
    .select('*')
    .single();
  if (error) throw error;
  const merged: BotSettings = {
    ...DEFAULT_BOT_SETTINGS,
    ...data,
    office_wallet_opening_balance: Number(data.office_wallet_opening_balance ?? DEFAULT_BOT_SETTINGS.office_wallet_opening_balance),
  };
  settingsCache = { data: merged, loadedAt: Date.now() };
  return merged;
}

export function invalidateSettingsCache(): void {
  settingsCache = null;
}
