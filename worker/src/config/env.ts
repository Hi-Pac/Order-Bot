import dotenv from 'dotenv';
import path from 'path';
import { z } from 'zod';

// Load worker/.env first, fallback to repo root .env for convenience during local dev
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  ALLOWED_ORIGINS: z.string().default('http://localhost:5173,http://localhost:3000'),

  // Dedicated Bot Supabase Project
  BOT_SUPABASE_URL: z.string().default(''),
  BOT_SUPABASE_SERVICE_ROLE_KEY: z.string().default(''),

  // Existing Elharamain ERP Supabase (100% Read-Only)
  ERP_SUPABASE_URL: z.string().default(process.env.SUPABASE_URL || ''),
  ERP_SUPABASE_SERVICE_ROLE_KEY: z.string().default(process.env.SUPABASE_SERVICE_ROLE_KEY || ''),
  ERP_SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(60).default(5),

  // Gemini AI
  GEMINI_API_KEY: z.string().default(''),
  GEMINI_VISION_MODEL: z.string().default('gemini-2.5-flash-lite'),
  GEMINI_TEXT_MODEL: z.string().default('gemini-2.5-flash-lite'),

  // Optional Telegram Alerts
  TELEGRAM_BOT_TOKEN: z.string().default(''),
  TELEGRAM_CHAT_ID: z.string().default(''),
});

export type AppEnv = z.infer<typeof EnvSchema>;

export const env: AppEnv = EnvSchema.parse(process.env);

export function getAllowedOrigins(): string[] {
  return env.ALLOWED_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isBotSupabaseConfigured(): boolean {
  return Boolean(env.BOT_SUPABASE_URL && env.BOT_SUPABASE_SERVICE_ROLE_KEY);
}

export function isErpConfigured(): boolean {
  return Boolean(env.ERP_SUPABASE_URL && env.ERP_SUPABASE_SERVICE_ROLE_KEY);
}

export function isGeminiConfigured(): boolean {
  return Boolean(env.GEMINI_API_KEY);
}

export function isTelegramConfigured(): boolean {
  return Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
}
