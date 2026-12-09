import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://ljdpqcxagbxesozhkdju.supabase.co';
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  'sb_publishable_7-rsGvJxYIpv1mrQ_wicyA_uCqZ_tRP';

export const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
