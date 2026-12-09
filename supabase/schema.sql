-- Optional Supabase schema upgrade if you want all supplemental columns and tables in Supabase directly.
-- The Express backend already runs against the existing `complaints` and `citizens` tables out of the box.

ALTER TABLE public.complaints
  ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS location_address TEXT,
  ADD COLUMN IF NOT EXISTS audio_url TEXT,
  ADD COLUMN IF NOT EXISTS ai_confidence DOUBLE PRECISION DEFAULT 0.92,
  ADD COLUMN IF NOT EXISTS ai_tags JSONB DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS ai_analysis TEXT,
  ADD COLUMN IF NOT EXISTS department_id INTEGER,
  ADD COLUMN IF NOT EXISTS department_name TEXT,
  ADD COLUMN IF NOT EXISTS assigned_staff TEXT,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
  ADD COLUMN IF NOT EXISTS resolution_remarks TEXT;

CREATE TABLE IF NOT EXISTS public.departments (
  id BIGSERIAL PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  category_key TEXT NOT NULL,
  head TEXT,
  phone TEXT,
  email TEXT,
  zone TEXT,
  active BOOLEAN DEFAULT TRUE,
  sla_hours INTEGER DEFAULT 24
);

CREATE TABLE IF NOT EXISTS public.activity_logs (
  id BIGSERIAL PRIMARY KEY,
  complaint_id BIGINT REFERENCES public.complaints(id) ON DELETE CASCADE,
  tracking_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.notifications (
  id BIGSERIAL PRIMARY KEY,
  user_phone TEXT,
  role TEXT DEFAULT 'citizen',
  complaint_id BIGINT REFERENCES public.complaints(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  type TEXT DEFAULT 'info',
  is_read BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
