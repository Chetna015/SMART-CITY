-- Eco-Saathi Complete Supabase-Only Schema Migration
-- Run this script once in your Supabase Dashboard -> SQL Editor.
-- It is idempotent (safe to re-run) and upgrades your Supabase project so it stores
-- 100% of Eco-Saathi data without needing local SQLite (ecosaathi.db).

-- 1. Extend existing `complaints` table with all location, media, AI, routing, resolution, and cluster columns
ALTER TABLE public.complaints
  ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS location_address TEXT,
  ADD COLUMN IF NOT EXISTS image_urls JSONB DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS audio_url TEXT,
  ADD COLUMN IF NOT EXISTS ai_confidence DOUBLE PRECISION DEFAULT 0.92,
  ADD COLUMN IF NOT EXISTS ai_tags JSONB DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS ai_analysis TEXT,
  ADD COLUMN IF NOT EXISTS department_id BIGINT,
  ADD COLUMN IF NOT EXISTS department_name TEXT,
  ADD COLUMN IF NOT EXISTS assigned_staff TEXT,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
  ADD COLUMN IF NOT EXISTS resolution_remarks TEXT,
  ADD COLUMN IF NOT EXISTS resolution_image_url TEXT,
  ADD COLUMN IF NOT EXISTS resolution_lat DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS resolution_lng DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS resolution_ai_verification TEXT,
  ADD COLUMN IF NOT EXISTS cluster_id TEXT,
  ADD COLUMN IF NOT EXISTS cluster_count INTEGER DEFAULT 1,
  ADD COLUMN IF NOT EXISTS is_cluster_lead BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS priority_escalated BOOLEAN DEFAULT FALSE;

-- 2. Citizens table (if not already present)
CREATE TABLE IF NOT EXISTS public.citizens (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT UNIQUE NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 3. Municipal Departments table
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

-- Seed the 7 default departments with deterministic IDs 1..7
INSERT INTO public.departments (id, name, category_key, head, phone, email, zone, active, sla_hours)
VALUES
  (1, 'Health & Sanitation Department', 'garbage', 'Sonia Verma', '+91 91234 56789', 'sanitation@eco.gov.in', 'Zone A - Sigra & Central', TRUE, 24),
  (2, 'Public Works Department (PWD)', 'pothole', 'Ramesh Kumar', '+91 98765 43210', 'pwd@eco.gov.in', 'Zone B - Cantt & North', TRUE, 48),
  (3, 'Electricity & Lighting Board', 'streetlight', 'Anil Sharma', '+91 98221 12345', 'lighting@eco.gov.in', 'Zone C - DLW & South', TRUE, 18),
  (4, 'Jal Sansthan (Water Works)', 'water_leak', 'Pooja Tiwari', '+91 99112 33445', 'water@eco.gov.in', 'Zone D - Bhelupur & Dashashwamedh', TRUE, 12),
  (5, 'Sewage & Drainage Department', 'sewage', 'Vikram Yadav', '+91 94150 99887', 'sewage@eco.gov.in', 'Zone E - Assi & Lanka', TRUE, 24),
  (6, 'Traffic & Transport Authority', 'traffic_signal', 'Manish Gupta', '+91 93350 44556', 'traffic@eco.gov.in', 'Zone Central', TRUE, 6),
  (7, 'Horticulture & Urban Forestry', 'tree', 'Dr. Radhika Sen', '+91 97210 77665', 'parks@eco.gov.in', 'All Zones', TRUE, 36)
ON CONFLICT (name) DO NOTHING;

SELECT setval(
  pg_get_serial_sequence('public.departments', 'id'),
  GREATEST(COALESCE((SELECT MAX(id) FROM public.departments), 1), 7),
  TRUE
);

-- 4. Users table (Super Admin, Department Admins, Citizens)
CREATE TABLE IF NOT EXISTS public.users (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  role TEXT NOT NULL DEFAULT 'citizen',
  department_id BIGINT REFERENCES public.departments(id) ON DELETE SET NULL,
  password TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS users_email_role_unique_idx
  ON public.users (LOWER(email), role)
  WHERE email IS NOT NULL;

INSERT INTO public.users (name, email, phone, role, department_id, password)
SELECT v.name, v.email, v.phone, v.role, v.department_id, v.password
FROM (VALUES
  ('Super Administrator', 'admin@eco.com', '+91 99999 00001', 'superadmin', NULL::BIGINT, '123456'),
  ('Sanitation Dept Admin', 'dept@eco.com', '+91 91234 56789', 'dept_admin', 1::BIGINT, '123456'),
  ('PWD Admin', 'pwd@dept.com', '+91 98765 43210', 'dept_admin', 2::BIGINT, '123456'),
  ('Lighting Admin', 'lighting@dept.com', '+91 98221 12345', 'dept_admin', 3::BIGINT, '123456'),
  ('Jal Sansthan Admin', 'water@dept.com', '+91 99112 33445', 'dept_admin', 4::BIGINT, '123456'),
  ('Sewage Dept Admin', 'sewage@eco.gov.in', '+91 94150 99887', 'dept_admin', 5::BIGINT, '123456'),
  ('Traffic Dept Admin', 'traffic@dept.com', '+91 93350 44556', 'dept_admin', 6::BIGINT, '123456'),
  ('Horticulture Dept Admin', 'parks@dept.com', '+91 97210 77665', 'dept_admin', 7::BIGINT, '123456'),
  ('Citizen Yash', 'yashcube07@gmail.com', '9125900756', 'citizen', NULL::BIGINT, '123456')
) AS v(name, email, phone, role, department_id, password)
WHERE NOT EXISTS (
  SELECT 1 FROM public.users u
  WHERE LOWER(u.email) = LOWER(v.email) AND u.role = v.role
);

-- 5. Activity Logs (Audit timeline per complaint)
CREATE TABLE IF NOT EXISTS public.activity_logs (
  id BIGSERIAL PRIMARY KEY,
  complaint_id BIGINT REFERENCES public.complaints(id) ON DELETE CASCADE,
  tracking_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS activity_logs_complaint_id_idx ON public.activity_logs (complaint_id);

-- 6. Notifications (Citizen & Department Admin alerts)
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

CREATE INDEX IF NOT EXISTS notifications_user_role_idx ON public.notifications (user_phone, role);

-- 7. Permissions for Express backend (works with anon/publishable key or SUPABASE_SERVICE_ROLE_KEY)
-- For stricter production security, enable RLS with policies and set SUPABASE_SERVICE_ROLE_KEY in .env.
ALTER TABLE public.departments DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.users DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.activity_logs DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications DISABLE ROW LEVEL SECURITY;

GRANT ALL ON TABLE
  public.complaints,
  public.citizens,
  public.departments,
  public.users,
  public.activity_logs,
  public.notifications
TO anon, authenticated, service_role;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public
TO anon, authenticated, service_role;
