/**
 * Supabase client.
 *
 * Auth tokens go in SecureStore rather than AsyncStorage. A shared greenhouse
 * phone is not a personal device, and AsyncStorage is plain text on disk.
 *
 * autoRefreshToken is deliberately left ON but the engine also tolerates an
 * expired session, because a device can be offline for longer than the refresh
 * window. Sync failures caused by an expired token must surface as "sign in
 * again", not as rows silently rotting in the outbox.
 */

import 'react-native-url-polyfill/auto';
import * as SecureStore from 'expo-secure-store';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const SecureStoreAdapter = {
  getItem: (key: string) => SecureStore.getItemAsync(key),
  setItem: (key: string, value: string) => SecureStore.setItemAsync(key, value),
  removeItem: (key: string) => SecureStore.deleteItemAsync(key),
};

const url = process.env.EXPO_PUBLIC_SUPABASE_URL ?? '';
const anonKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? '';

export const supabase: SupabaseClient = createClient(url, anonKey, {
  auth: {
    storage: SecureStoreAdapter,
    autoRefreshToken: true,
    persistSession: true,
    // No URL session detection: there is no browser redirect in a native app.
    detectSessionInUrl: false,
  },
});

export const CAPTURES_BUCKET = 'captures';

/**
 * Storage key layout must match the RLS policy in 20260728000002_rls.sql, which
 * authorises from the FIRST path segment. Changing this shape silently breaks
 * uploads with a permission error, so it lives in one function.
 */
export function storageKey(orgId: string, sessionId: string, captureUuid: string): string {
  return `${orgId}/${sessionId}/${captureUuid}.jpg`;
}

export async function currentOrgId(): Promise<string | null> {
  const { data: userRes } = await supabase.auth.getUser();
  const uid = userRes?.user?.id;
  if (!uid) return null;
  const { data, error } = await supabase
    .from('profiles')
    .select('organisation_id')
    .eq('id', uid)
    .single();
  if (error) return null;
  return data?.organisation_id ?? null;
}

export async function hasValidSession(): Promise<boolean> {
  const { data } = await supabase.auth.getSession();
  return !!data.session;
}
