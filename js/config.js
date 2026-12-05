/**
 * Pulse configuration.
 *
 * 1. Create a project at https://supabase.com
 * 2. Open Project Settings → API
 * 3. Replace the two values below with your Project URL and the public anon
 *    (or publishable) key. Never put the service-role key in this file.
 * 4. Run sql/schema.sql in the Supabase SQL Editor.
 * 5. Reload this app.
 */
export const SUPABASE_URL = "https://zhffxmjirswydezlrxsq.supabase.co/rest/v1/";
export const SUPABASE_ANON_KEY = "sb_publishable_KWxwWAx69QFcGxBEOwTb8A_bqDUVYOy";

export function isConfigured() {
  const url = SUPABASE_URL.trim();
  const key = SUPABASE_ANON_KEY.trim();
  const urlReady = /^https:\/\/.+\.supabase\.co\/?$/i.test(url) && !/Yhttps:/zhffxmjirswydezlrxsq.supabase.co/rest/v1//i.test(url);
  const keyReady = key.length > 20 && !/YOUR_SUPABASE_ANON_KEY/i.test(key);
  return urlReady && keyReady;
}
