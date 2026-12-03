import {
  AuthenticationCreds,
  AuthenticationState,
  BufferJSON,
  initAuthCreds,
  proto,
  SignalDataTypeMap,
} from '@whiskeysockets/baileys';
import { getBotSupabase } from '../lib/supabase';
import { logger } from '../lib/logger';

/**
 * Cloud-persisted Baileys Auth State stored in Supabase (`public.bot_wa_auth`).
 * Survives Railway / Fly.io / Docker redeploys without requiring QR re-scans.
 */
export async function useSupabaseAuthState(): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  clearAuthState: () => Promise<void>;
}> {
  const sb = getBotSupabase();
  const cache = new Map<string, unknown>();

  const readData = async (key: string): Promise<unknown | null> => {
    if (cache.has(key)) return cache.get(key) ?? null;
    const { data, error } = await sb.from('bot_wa_auth').select('value').eq('key', key).maybeSingle();
    if (error) {
      logger.warn({ key, error }, 'Failed reading bot_wa_auth key');
      return null;
    }
    if (!data?.value) return null;
    const revived = JSON.parse(JSON.stringify(data.value), BufferJSON.reviver);
    cache.set(key, revived);
    return revived;
  };

  const writeData = async (key: string, value: unknown): Promise<void> => {
    cache.set(key, value);
    const serialized = JSON.parse(JSON.stringify(value, BufferJSON.replacer));
    const { error } = await sb
      .from('bot_wa_auth')
      .upsert({ key, value: serialized, updated_at: new Date().toISOString() }, { onConflict: 'key' });
    if (error) {
      logger.error({ key, error }, 'Failed writing bot_wa_auth key');
    }
  };

  const removeData = async (key: string): Promise<void> => {
    cache.delete(key);
    const { error } = await sb.from('bot_wa_auth').delete().eq('key', key);
    if (error) {
      logger.warn({ key, error }, 'Failed deleting bot_wa_auth key');
    }
  };

  const clearAuthState = async (): Promise<void> => {
    cache.clear();
    const { error } = await sb.from('bot_wa_auth').delete().neq('key', '__never__');
    if (error) {
      logger.error({ error }, 'Failed clearing bot_wa_auth table');
    }
  };

  const creds: AuthenticationCreds = ((await readData('creds')) as AuthenticationCreds) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const result: { [id: string]: SignalDataTypeMap[T] } = {};
          const keysToFetch = ids.map((id) => `${type}-${id}`);
          const missingKeys = keysToFetch.filter((k) => !cache.has(k));

          if (missingKeys.length > 0) {
            const { data } = await sb.from('bot_wa_auth').select('key, value').in('key', missingKeys);
            for (const row of data || []) {
              const revived = JSON.parse(JSON.stringify(row.value), BufferJSON.reviver);
              cache.set(row.key, revived);
            }
          }

          for (const id of ids) {
            const k = `${type}-${id}`;
            let val = cache.get(k) as SignalDataTypeMap[T] | undefined;
            if (type === 'app-state-sync-key' && val) {
              val = proto.Message.AppStateSyncKeyData.fromObject(val as Record<string, unknown>) as unknown as SignalDataTypeMap[T];
            }
            if (val !== undefined) {
              result[id] = val;
            }
          }
          return result;
        },
        set: async (data) => {
          const upserts: Array<{ key: string; value: unknown; updated_at: string }> = [];
          const deletes: string[] = [];
          const nowIso = new Date().toISOString();

          for (const category of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
            const categoryData = data[category];
            if (!categoryData) continue;
            for (const id of Object.keys(categoryData)) {
              const value = categoryData[id];
              const key = `${category}-${id}`;
              if (value) {
                cache.set(key, value);
                upserts.push({
                  key,
                  value: JSON.parse(JSON.stringify(value, BufferJSON.replacer)),
                  updated_at: nowIso,
                });
              } else {
                cache.delete(key);
                deletes.push(key);
              }
            }
          }

          if (upserts.length > 0) {
            const { error } = await sb.from('bot_wa_auth').upsert(upserts, { onConflict: 'key' });
            if (error) logger.error({ error }, 'Batch upsert to bot_wa_auth failed');
          }
          if (deletes.length > 0) {
            const { error } = await sb.from('bot_wa_auth').delete().in('key', deletes);
            if (error) logger.warn({ error }, 'Batch delete from bot_wa_auth failed');
          }
        },
      },
    },
    saveCreds: () => writeData('creds', creds),
    clearAuthState,
  };
}
