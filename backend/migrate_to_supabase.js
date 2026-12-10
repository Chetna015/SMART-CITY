import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { supabase } from './supabase.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const envPath = path.resolve(__dirname, '..', '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envPath);
}

const dbPath = path.resolve(__dirname, '..', 'ecosaathi.db');

function parseJsonSafe(raw, fallback) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

async function runMigration() {
  if (!fs.existsSync(dbPath)) {
    console.log('[Migrate] No local ecosaathi.db found. Nothing to migrate.');
    return;
  }

  // Verify schema is applied in Supabase
  for (const table of ['complaints', 'citizens', 'departments', 'users', 'activity_logs', 'notifications']) {
    const { error } = await supabase.from(table).select('id').limit(1);
    if (error) {
      console.error(`[Migrate] Supabase table "${table}" check failed: ${error.message}`);
      console.error('[Migrate] Please run supabase/schema.sql in your Supabase Dashboard -> SQL Editor first.');
      process.exit(1);
    }
  }

  const { error: colErr } = await supabase
    .from('complaints')
    .select('lat, lng, image_urls, cluster_id, resolution_image_url')
    .limit(1);
  if (colErr) {
    console.error(`[Migrate] Supabase complaints extended columns missing: ${colErr.message}`);
    console.error('[Migrate] Please run supabase/schema.sql in your Supabase Dashboard -> SQL Editor first.');
    process.exit(1);
  }

  const db = new DatabaseSync(dbPath);

  // 1. Migrate custom departments (if any beyond seeded ones)
  const localDepts = db.prepare('SELECT * FROM departments ORDER BY id ASC').all();
  const { data: supaDepts } = await supabase.from('departments').select('*');
  const supaDeptByName = new Map((supaDepts || []).map((d) => [String(d.name).toLowerCase(), d]));
  const localToSupaDeptId = new Map();

  for (const d of localDepts) {
    const existing = supaDeptByName.get(String(d.name).toLowerCase());
    if (existing) {
      localToSupaDeptId.set(d.id, existing.id);
      continue;
    }
    const { data: inserted, error } = await supabase
      .from('departments')
      .insert([{
        name: d.name,
        category_key: d.category_key,
        head: d.head,
        phone: d.phone,
        email: d.email,
        zone: d.zone,
        active: Boolean(d.active),
        sla_hours: d.sla_hours ?? 24
      }])
      .select()
      .single();
    if (!error && inserted) {
      localToSupaDeptId.set(d.id, inserted.id);
      supaDeptByName.set(String(inserted.name).toLowerCase(), inserted);
    }
  }
  console.log(`[Migrate] Departments synced (${localDepts.length} local checked).`);

  // 2. Migrate users
  const localUsers = db.prepare('SELECT * FROM users ORDER BY id ASC').all();
  const { data: supaUsers } = await supabase.from('users').select('*');
  let migratedUsers = 0;

  for (const u of localUsers) {
    const emailLower = u.email ? String(u.email).trim().toLowerCase() : null;
    const phoneStr = u.phone ? String(u.phone).trim() : null;
    const exists = (supaUsers || []).some((su) => {
      if (emailLower && su.email && String(su.email).trim().toLowerCase() === emailLower && su.role === u.role) {
        return true;
      }
      if (!emailLower && phoneStr && su.phone && String(su.phone).trim() === phoneStr && su.role === u.role) {
        return true;
      }
      return false;
    });
    if (exists) continue;

    const mappedDeptId = u.department_id ? (localToSupaDeptId.get(u.department_id) ?? u.department_id) : null;
    const { data: inserted, error } = await supabase
      .from('users')
      .insert([{
        name: u.name,
        email: u.email || null,
        phone: u.phone || null,
        role: u.role || 'citizen',
        department_id: mappedDeptId,
        password: u.password || null
      }])
      .select()
      .single();
    if (!error && inserted) {
      supaUsers?.push(inserted);
      migratedUsers++;
    }
  }
  console.log(`[Migrate] Users synced (${migratedUsers} new users inserted).`);

  // 3. Migrate metadata onto existing Supabase complaints (matched by tracking_id)
  const { data: supaComplaints } = await supabase.from('complaints').select('*');
  const supaByTracking = new Map((supaComplaints || []).map((c) => [c.tracking_id, c]));
  const localIssues = db.prepare('SELECT * FROM issues ORDER BY id ASC').all();
  const localIssueIdToSupaComplaint = new Map();
  let updatedComplaints = 0;

  for (const li of localIssues) {
    const sc = supaByTracking.get(li.tracking_id);
    if (!sc) continue;
    localIssueIdToSupaComplaint.set(li.id, sc);

    const parsedImages = parseJsonSafe(li.image_urls, li.image_url ? [li.image_url] : []);
    const parsedTags = parseJsonSafe(li.ai_tags, []);
    const mappedDeptId = li.department_id ? (localToSupaDeptId.get(li.department_id) ?? li.department_id) : sc.department_id;

    const { error } = await supabase
      .from('complaints')
      .update({
        lat: sc.lat ?? li.lat,
        lng: sc.lng ?? li.lng,
        location_address: sc.location_address || li.location_address || null,
        image_urls: Array.isArray(sc.image_urls) && sc.image_urls.length > 0 ? sc.image_urls : parsedImages,
        audio_url: sc.audio_url || li.audio_url || null,
        ai_confidence: sc.ai_confidence ?? li.ai_confidence ?? 0.92,
        ai_tags: Array.isArray(sc.ai_tags) && sc.ai_tags.length > 0 ? sc.ai_tags : parsedTags,
        ai_analysis: sc.ai_analysis || li.ai_analysis || null,
        department_id: mappedDeptId,
        department_name: sc.department_name || li.department_name || null,
        assigned_staff: sc.assigned_staff ?? li.assigned_staff ?? null,
        rejection_reason: sc.rejection_reason ?? li.rejection_reason ?? null,
        resolution_remarks: sc.resolution_remarks ?? li.resolution_remarks ?? null,
        resolution_image_url: sc.resolution_image_url ?? li.resolution_image_url ?? null,
        resolution_lat: sc.resolution_lat ?? li.resolution_lat ?? null,
        resolution_lng: sc.resolution_lng ?? li.resolution_lng ?? null,
        resolution_ai_verification: sc.resolution_ai_verification ?? li.resolution_ai_verification ?? null,
        cluster_id: sc.cluster_id ?? li.cluster_id ?? null,
        cluster_count: sc.cluster_count ?? li.cluster_count ?? 1,
        is_cluster_lead: sc.is_cluster_lead ?? Boolean(li.is_cluster_lead),
        priority_escalated: sc.priority_escalated ?? Boolean(li.priority_escalated)
      })
      .eq('id', sc.id);

    if (!error) updatedComplaints++;
  }
  console.log(`[Migrate] Complaints metadata synced (${updatedComplaints} Supabase complaints enriched).`);

  // 4. Migrate activity_logs for existing Supabase complaints
  const localLogs = db.prepare('SELECT * FROM activity_logs ORDER BY id ASC').all();
  const { data: existingLogs } = await supabase.from('activity_logs').select('complaint_id, action, notes');
  const logKeys = new Set((existingLogs || []).map((l) => `${l.complaint_id}|${l.action}|${l.notes || ''}`));
  let migratedLogs = 0;

  for (const log of localLogs) {
    const sc = localIssueIdToSupaComplaint.get(log.issue_id);
    if (!sc) continue;
    const key = `${sc.id}|${log.action}|${log.notes || ''}`;
    if (logKeys.has(key)) continue;

    const { error } = await supabase.from('activity_logs').insert([{
      complaint_id: sc.id,
      tracking_id: sc.tracking_id,
      action: log.action,
      actor: log.actor,
      notes: log.notes || null
    }]);
    if (!error) {
      logKeys.add(key);
      migratedLogs++;
    }
  }
  console.log(`[Migrate] Activity logs synced (${migratedLogs} inserted).`);

  // 5. Migrate notifications for existing Supabase complaints
  const localNotifs = db.prepare('SELECT * FROM notifications ORDER BY id ASC').all();
  const { data: existingNotifs } = await supabase.from('notifications').select('complaint_id, user_phone, title, message');
  const notifKeys = new Set((existingNotifs || []).map((n) => `${n.complaint_id || ''}|${n.user_phone || ''}|${n.title}|${n.message}`));
  let migratedNotifs = 0;

  for (const n of localNotifs) {
    const sc = n.issue_id ? localIssueIdToSupaComplaint.get(n.issue_id) : null;
    if (n.issue_id && !sc) continue;
    const complaintId = sc ? sc.id : null;
    const userPhone =
      n.role === 'dept_admin' && n.user_phone && localToSupaDeptId.has(Number(n.user_phone))
        ? String(localToSupaDeptId.get(Number(n.user_phone)))
        : (n.user_phone || null);
    const key = `${complaintId || ''}|${userPhone || ''}|${n.title}|${n.message}`;
    if (notifKeys.has(key)) continue;

    const { error } = await supabase.from('notifications').insert([{
      user_phone: userPhone,
      role: n.role || 'citizen',
      complaint_id: complaintId,
      title: n.title,
      message: n.message,
      type: n.type || 'info',
      is_read: Boolean(n.is_read)
    }]);
    if (!error) {
      notifKeys.add(key);
      migratedNotifs++;
    }
  }
  console.log(`[Migrate] Notifications synced (${migratedNotifs} inserted).`);
  console.log('[Migrate] Done! Supabase now holds all project data.');
}

runMigration().catch((err) => {
  console.error('[Migrate] Fatal error:', err);
  process.exit(1);
});
