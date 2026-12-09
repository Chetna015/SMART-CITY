import express from 'express';
import cors from 'cors';
import multer from 'multer';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db, initDatabase } from './db.js';
import { analyzeCivicReport, verifyResolutionEvidence, getAIProviderStatus, CATEGORY_RULES } from './ai_engine.js';
import { extractExifGps } from './exif_gps.js';
import { supabase } from './supabase.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const envPath = path.resolve(__dirname, '..', '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envPath);
}

const uploadsDir = path.resolve(__dirname, '..', 'uploads');

if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Initialize database schema and seeds
initDatabase();

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve uploaded media
app.use('/uploads', express.static(uploadsDir));

// Configure Multer for photo and audio storage
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname) || (file.mimetype.includes('audio') ? '.webm' : '.jpg');
    cb(null, file.fieldname + '-' + uniqueSuffix + ext);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }
});

const MAX_IMAGES_PER_REPORT = 3;

const uploadFields = upload.fields([
  { name: 'image', maxCount: MAX_IMAGES_PER_REPORT },
  { name: 'voiceNote', maxCount: 1 }
]);
const uploadResolution = upload.single('resolutionImage');

async function readUploadedBuffer(file) {
  if (!file || !file.path) return null;
  try {
    return await fs.promises.readFile(file.path);
  } catch {
    return null;
  }
}

async function readUploadedImages(imageFiles = []) {
  const buffers = await Promise.all(imageFiles.map((file) => readUploadedBuffer(file)));
  return imageFiles
    .map((file, idx) => ({
      buffer: buffers[idx],
      mimeType: file?.mimetype || '',
      filename: file?.originalname || ''
    }))
    .filter((item) => item.buffer);
}

function parseImageUrls(raw, fallbackUrl = null) {
  if (Array.isArray(raw)) {
    const cleaned = raw.filter(Boolean);
    if (cleaned.length > 0) return cleaned;
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.filter(Boolean);
      }
    } catch {
      // Fall back to single URL below
    }
  }
  return fallbackUrl ? [fallbackUrl] : [];
}

async function cleanupUploadedFiles(...files) {
  await Promise.all(
    files
      .filter((file) => file && file.path)
      .map((file) => fs.promises.unlink(file.path).catch(() => {}))
  );
}

const ALLOWED_STATUSES = new Set(['pending', 'accepted', 'in-progress', 'resolved', 'rejected']);
const DEFAULT_LAT = 25.3176;
const DEFAULT_LNG = 82.9739;

function generateTrackingId() {
  const year = new Date().getFullYear();
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `ECO-${year}-${suffix}`;
}

function resolveDepartmentForCategory(category) {
  const normalized = String(category || '').trim().toLowerCase();
  const deptRow = db
    .prepare('SELECT id, name, category_key FROM departments WHERE LOWER(category_key) = ? LIMIT 1')
    .get(normalized);
  if (deptRow) {
    return { department_id: deptRow.id, department_name: deptRow.name };
  }
  const rule = CATEGORY_RULES.find((r) => r.category === normalized) || CATEGORY_RULES[0];
  return { department_id: rule.department_id, department_name: rule.name };
}

function getDepartmentCategories(departmentId) {
  const idNum = Number(departmentId);
  if (!Number.isFinite(idNum)) return [];
  const cats = new Set();
  const deptRows = db.prepare('SELECT category_key FROM departments WHERE id = ?').all(idNum);
  for (const row of deptRows) {
    if (row.category_key) cats.add(row.category_key.toLowerCase());
  }
  for (const rule of CATEGORY_RULES) {
    if (rule.department_id === idNum) cats.add(rule.category);
  }
  return Array.from(cats);
}

function getLocalMetadataMap(trackingIds) {
  const map = new Map();
  if (!trackingIds || trackingIds.length === 0) return map;
  const placeholders = trackingIds.map(() => '?').join(', ');
  const rows = db
    .prepare(`SELECT * FROM issues WHERE tracking_id IN (${placeholders})`)
    .all(...trackingIds);
  for (const row of rows) {
    map.set(row.tracking_id, row);
  }
  return map;
}

function ensureLocalIssueMetadata(complaint, extra = {}) {
  const existing = db
    .prepare('SELECT * FROM issues WHERE tracking_id = ?')
    .get(complaint.tracking_id);

  const dept = resolveDepartmentForCategory(complaint.category);
  const departmentId = extra.department_id ?? existing?.department_id ?? dept.department_id;
  const departmentName = extra.department_name ?? existing?.department_name ?? dept.department_name;

  if (existing) {
    const updates = [];
    const params = [];
    const fields = {
      status: complaint.status,
      updated_at: complaint.updated_at || new Date().toISOString(),
      assigned_staff: extra.assigned_staff,
      rejection_reason: extra.rejection_reason,
      resolution_remarks: extra.resolution_remarks,
      resolution_image_url: extra.resolution_image_url,
      resolution_lat: extra.resolution_lat,
      resolution_lng: extra.resolution_lng,
      resolution_ai_verification: extra.resolution_ai_verification,
      department_id: departmentId,
      department_name: departmentName
    };
    for (const [key, val] of Object.entries(fields)) {
      if (val !== undefined) {
        updates.push(`${key} = ?`);
        params.push(val);
      }
    }
    if (updates.length > 0) {
      params.push(existing.id);
      db.prepare(`UPDATE issues SET ${updates.join(', ')} WHERE id = ?`).run(...params);
    }
    return db.prepare('SELECT * FROM issues WHERE id = ?').get(existing.id);
  }

  const info = db.prepare(`
    INSERT INTO issues (
      tracking_id, title, description, category, priority, status,
      lat, lng, area, landmark, location_address, image_url, image_urls, audio_url,
      ai_confidence, ai_tags, ai_analysis, reporter_name, reporter_phone,
      department_id, department_name, assigned_staff, rejection_reason, resolution_remarks,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    complaint.tracking_id,
    complaint.title,
    complaint.description || '',
    complaint.category || 'garbage',
    complaint.priority || 'Medium',
    complaint.status || 'pending',
    extra.lat ?? DEFAULT_LAT,
    extra.lng ?? DEFAULT_LNG,
    complaint.area || 'Local Ward',
    complaint.landmark || 'Near Location',
    extra.location_address || `${complaint.area || ''}, ${complaint.landmark || ''}`.replace(/^,\s*|,\s*$/g, ''),
    complaint.image_url || null,
    JSON.stringify(parseImageUrls(extra.image_urls, complaint.image_url || null)),
    extra.audio_url || null,
    extra.ai_confidence ?? 0.9,
    extra.ai_tags ? JSON.stringify(extra.ai_tags) : '[]',
    extra.ai_analysis || null,
    complaint.reporter_name || 'Citizen',
    complaint.reporter_phone || '',
    departmentId,
    departmentName,
    extra.assigned_staff ?? null,
    extra.rejection_reason ?? null,
    extra.resolution_remarks ?? null,
    complaint.created_at || new Date().toISOString(),
    complaint.updated_at || new Date().toISOString()
  );

  return db.prepare('SELECT * FROM issues WHERE id = ?').get(Number(info.lastInsertRowid));
}

function getClusterSiblingsMap() {
  const map = new Map();
  const rows = db
    .prepare('SELECT tracking_id, cluster_id FROM issues WHERE cluster_id IS NOT NULL ORDER BY id ASC')
    .all();
  for (const r of rows) {
    if (!map.has(r.cluster_id)) map.set(r.cluster_id, []);
    map.get(r.cluster_id).push(r.tracking_id);
  }
  return map;
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const CLUSTER_RADIUS_METERS = 150;

function isSameProblemSamePlace(a, b) {
  const catA = String(a.category || '').trim().toLowerCase();
  const catB = String(b.category || '').trim().toLowerCase();
  if (!catA || catA !== catB) return false;

  const latA = Number(a.lat);
  const lngA = Number(a.lng);
  const latB = Number(b.lat);
  const lngB = Number(b.lng);
  if (!Number.isFinite(latA) || !Number.isFinite(lngA) || !Number.isFinite(latB) || !Number.isFinite(lngB)) {
    return false;
  }

  const isDefaultA = Math.abs(latA - DEFAULT_LAT) < 1e-5 && Math.abs(lngA - DEFAULT_LNG) < 1e-5;
  const isDefaultB = Math.abs(latB - DEFAULT_LAT) < 1e-5 && Math.abs(lngB - DEFAULT_LNG) < 1e-5;
  if (isDefaultA && isDefaultB) {
    const areaA = String(a.area || '').trim().toLowerCase();
    const areaB = String(b.area || '').trim().toLowerCase();
    return Boolean(areaA && areaA === areaB);
  }

  return haversineMeters(latA, lngA, latB, lngB) <= CLUSTER_RADIUS_METERS;
}

async function syncIssueClusters({ newIssueId = null } = {}) {
  let supaActiveSet = null;
  try {
    const { data: supaRows, error } = await supabase
      .from('complaints')
      .select('tracking_id, status');
    if (!error && Array.isArray(supaRows)) {
      supaActiveSet = new Set(
        supaRows
          .filter((r) => !['resolved', 'rejected'].includes(String(r.status || '').toLowerCase()))
          .map((r) => r.tracking_id)
      );
    }
  } catch {
    supaActiveSet = null;
  }

  const allLocalActiveRows = db
    .prepare("SELECT * FROM issues WHERE LOWER(status) NOT IN ('resolved', 'rejected') ORDER BY id ASC")
    .all();

  const activeRows = supaActiveSet
    ? allLocalActiveRows.filter((row) => supaActiveSet.has(row.tracking_id))
    : allLocalActiveRows;

  // Clear cluster assignment on closed or non-Supabase-active issues
  const activeIds = new Set(activeRows.map((r) => r.id));
  const resetClusterStmt = db.prepare(
    'UPDATE issues SET cluster_id = NULL, cluster_count = 1, is_cluster_lead = 0 WHERE id = ?'
  );
  for (const row of allLocalActiveRows) {
    if (!activeIds.has(row.id) && (row.cluster_id !== null || row.cluster_count !== 1 || row.is_cluster_lead !== 0)) {
      resetClusterStmt.run(row.id);
    }
  }
  db.prepare(
    "UPDATE issues SET cluster_id = NULL, cluster_count = 1, is_cluster_lead = 0 WHERE LOWER(status) IN ('resolved', 'rejected') AND (cluster_id IS NOT NULL OR cluster_count != 1 OR is_cluster_lead != 0)"
  ).run();

  const visited = new Set();
  const clustersToEscalateSupabase = [];
  let newIssueClusterInfo = null;

  const updateClusterStmt = db.prepare(`
    UPDATE issues
    SET cluster_id = ?, cluster_count = ?, is_cluster_lead = ?, priority = ?, priority_escalated = ?
    WHERE id = ?
  `);

  for (let i = 0; i < activeRows.length; i++) {
    if (visited.has(activeRows[i].id)) continue;

    const queue = [activeRows[i]];
    const component = [];
    visited.add(activeRows[i].id);

    while (queue.length > 0) {
      const current = queue.shift();
      component.push(current);
      for (let j = 0; j < activeRows.length; j++) {
        const candidate = activeRows[j];
        if (!visited.has(candidate.id) && isSameProblemSamePlace(current, candidate)) {
          visited.add(candidate.id);
          queue.push(candidate);
        }
      }
    }

    component.sort((a, b) => a.id - b.id);

    if (component.length >= 2) {
      const lead = component[0];
      const clusterId = `CLU-${lead.tracking_id}`;
      const count = component.length;

      for (let idx = 0; idx < component.length; idx++) {
        const row = component[idx];
        const isLead = idx === 0 ? 1 : 0;
        const alreadyHigh = String(row.priority || '').toLowerCase() === 'high';
        const escalated = alreadyHigh ? (row.priority_escalated ? 1 : 0) : 1;

        updateClusterStmt.run(clusterId, count, isLead, 'High', escalated, row.id);

        if (!alreadyHigh) {
          clustersToEscalateSupabase.push(row.tracking_id);
        }

        if (newIssueId && row.id === newIssueId) {
          newIssueClusterInfo = {
            cluster_id: clusterId,
            cluster_count: count,
            lead_tracking_id: lead.tracking_id,
            is_cluster_lead: Boolean(isLead),
            department_id: row.department_id
          };
        }
      }
    } else {
      const single = component[0];
      updateClusterStmt.run(null, 1, 0, single.priority || 'Medium', single.priority_escalated || 0, single.id);
    }
  }

  if (clustersToEscalateSupabase.length > 0) {
    try {
      await supabase
        .from('complaints')
        .update({ priority: 'High' })
        .in('tracking_id', clustersToEscalateSupabase);
    } catch (err) {
      console.warn('Supabase cluster priority sync warning:', err.message);
    }
  }

  if (newIssueId && newIssueClusterInfo) {
    const { cluster_id, cluster_count, lead_tracking_id, department_id } = newIssueClusterInfo;
    db.prepare(`
      INSERT INTO activity_logs (issue_id, action, actor, notes)
      VALUES (?, 'Clustered & Prioritized', 'Eco-Saathi Geo-Cluster Engine', ?)
    `).run(
      newIssueId,
      `Grouped into ${cluster_id} (${cluster_count} reports for the same issue within ${CLUSTER_RADIUS_METERS}m). Ticket ${lead_tracking_id} prioritized to HIGH.`
    );

    if (department_id) {
      db.prepare(`
        INSERT INTO notifications (user_phone, role, issue_id, title, message, type)
        VALUES (?, 'dept_admin', ?, ?, ?, 'urgent')
      `).run(
        String(department_id),
        newIssueId,
        `Cluster Hotspot Alert (${cluster_count} Reports)`,
        `Multiple reports received at the same location (${cluster_id}). Lead ticket ${lead_tracking_id} escalated to HIGH priority.`
      );
    }
  }
}

function enrichComplaint(complaint, metaMap = null, siblingsMap = null) {
  const meta = metaMap ? metaMap.get(complaint.tracking_id) : db.prepare('SELECT * FROM issues WHERE tracking_id = ?').get(complaint.tracking_id);
  const dept = resolveDepartmentForCategory(complaint.category);
  const primaryImageUrl = complaint.image_url || meta?.image_url || null;
  const imageUrls = parseImageUrls(complaint.image_urls ?? meta?.image_urls, primaryImageUrl);
  const clusterId = meta?.cluster_id || null;
  const clusterCount = meta?.cluster_count || 1;
  const resolvedSiblingsMap = siblingsMap || (clusterId ? getClusterSiblingsMap() : null);
  const clusterTicketIds = clusterId && resolvedSiblingsMap ? (resolvedSiblingsMap.get(clusterId) || []) : [];

  return {
    ...complaint,
    priority: meta?.priority || complaint.priority,
    image_url: primaryImageUrl || imageUrls[0] || '',
    image_urls: imageUrls,
    lat: complaint.lat ?? meta?.lat ?? DEFAULT_LAT,
    lng: complaint.lng ?? meta?.lng ?? DEFAULT_LNG,
    location_address: complaint.location_address || meta?.location_address || [complaint.area, complaint.landmark].filter(Boolean).join(', '),
    audio_url: complaint.audio_url ?? meta?.audio_url ?? null,
    ai_confidence: complaint.ai_confidence ?? meta?.ai_confidence ?? null,
    ai_tags: complaint.ai_tags ?? meta?.ai_tags ?? null,
    ai_analysis: complaint.ai_analysis ?? meta?.ai_analysis ?? null,
    department_id: complaint.department_id ?? meta?.department_id ?? dept.department_id,
    department_name: complaint.department_name || meta?.department_name || dept.department_name,
    assigned_staff: complaint.assigned_staff ?? meta?.assigned_staff ?? null,
    rejection_reason: complaint.rejection_reason ?? meta?.rejection_reason ?? null,
    resolution_remarks: complaint.resolution_remarks ?? meta?.resolution_remarks ?? null,
    resolution_image_url: complaint.resolution_image_url ?? meta?.resolution_image_url ?? null,
    resolution_lat: complaint.resolution_lat ?? meta?.resolution_lat ?? null,
    resolution_lng: complaint.resolution_lng ?? meta?.resolution_lng ?? null,
    resolution_ai_verification: complaint.resolution_ai_verification ?? meta?.resolution_ai_verification ?? null,
    cluster_id: clusterId,
    cluster_count: clusterCount,
    is_cluster_lead: Boolean(meta?.is_cluster_lead),
    priority_escalated: Boolean(meta?.priority_escalated),
    cluster_ticket_ids: clusterTicketIds
  };
}

async function findSupabaseComplaint(idOrTrackingId) {
  const raw = String(idOrTrackingId || '').trim();
  if (!raw) return null;
  const query = supabase.from('complaints').select('*');
  const { data, error } = /^\d+$/.test(raw)
    ? await query.eq('id', Number(raw)).maybeSingle()
    : await query.eq('tracking_id', raw).maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

function computeMonthlySeries(rows) {
  const now = new Date();
  const buckets = [];
  const bucketIndex = new Map();
  for (let offset = 5; offset >= 0; offset--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1));
    const key = `${d.getUTCFullYear()}-${d.getUTCMonth()}`;
    const label = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
    bucketIndex.set(key, buckets.length);
    buckets.push({ month: label, issues: 0 });
  }
  for (const row of rows) {
    if (!row.created_at) continue;
    const d = new Date(row.created_at);
    if (Number.isNaN(d.getTime())) continue;
    const key = `${d.getUTCFullYear()}-${d.getUTCMonth()}`;
    const idx = bucketIndex.get(key);
    if (idx !== undefined) {
      buckets[idx].issues += 1;
    }
  }
  return buckets;
}

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'Eco-Saathi Civic Engine', time: new Date().toISOString() });
});

// AI provider capability status
app.get('/api/ai/status', (req, res) => {
  res.json({ success: true, ...getAIProviderStatus() });
});

// -----------------------------------------------------------------------------
// 1. AI PREVIEW / REAL-TIME MULTIMODAL ANALYSIS ENDPOINT
// -----------------------------------------------------------------------------
app.post('/api/ai/analyze', uploadFields, async (req, res) => {
  try {
    const { description = '', landmark = '', area = '', audioTranscript = '' } = req.body;
    const imageFiles = (req.files?.image || []).slice(0, MAX_IMAGES_PER_REPORT);
    const voiceFile = req.files?.voiceNote?.[0] || null;
    const imageFilename = imageFiles.length > 0
      ? imageFiles.map((f) => f.originalname).join(' ')
      : (req.body.imageFilename || '');

    const [images, audioBuffer] = await Promise.all([
      readUploadedImages(imageFiles),
      readUploadedBuffer(voiceFile)
    ]);

    await cleanupUploadedFiles(...imageFiles, voiceFile);

    const analysis = await analyzeCivicReport({
      images,
      imageFilename,
      audioBuffer,
      audioMimeType: voiceFile?.mimetype || '',
      audioFilename: voiceFile?.originalname || '',
      description,
      audioTranscript,
      landmark,
      area
    });

    res.json({
      success: true,
      analysis
    });
  } catch (err) {
    console.error('AI Analysis Error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// -----------------------------------------------------------------------------
// 1B. REAL-TIME RESOLUTION PROOF VERIFICATION ENDPOINT
// -----------------------------------------------------------------------------
const RESOLUTION_GEO_RADIUS_METERS = 250;

async function validateResolutionEvidence({
  issueEnriched,
  resolutionFile,
  resolutionLat,
  resolutionLng,
  resolutionRemarks = ''
}) {
  if (!resolutionFile) {
    return {
      ok: false,
      status: 400,
      code: 'RESOLUTION_PHOTO_REQUIRED',
      message: 'A geo-tagged resolution proof photo is required before closing this complaint.'
    };
  }

  const resLat = Number.parseFloat(resolutionLat);
  const resLng = Number.parseFloat(resolutionLng);
  if (!Number.isFinite(resLat) || !Number.isFinite(resLng)) {
    return {
      ok: false,
      status: 400,
      code: 'RESOLUTION_GEOTAG_REQUIRED',
      message: 'Live GPS geotag coordinates are required with the resolution proof photo.'
    };
  }

  const issueLat = Number(issueEnriched.lat);
  const issueLng = Number(issueEnriched.lng);
  let distanceMeters = null;

  if (Number.isFinite(issueLat) && Number.isFinite(issueLng)) {
    distanceMeters = haversineMeters(issueLat, issueLng, resLat, resLng);
    if (distanceMeters > RESOLUTION_GEO_RADIUS_METERS) {
      return {
        ok: false,
        status: 422,
        code: 'RESOLUTION_GEOTAG_OUT_OF_RANGE',
        distanceMeters: Math.round(distanceMeters),
        message: `Live GPS geotag is ${Math.round(distanceMeters)}m away from the complaint location. You must capture evidence within ${RESOLUTION_GEO_RADIUS_METERS}m of the reported site.`
      };
    }
  }

  const resBuffer = await readUploadedBuffer(resolutionFile);
  if (!resBuffer || resBuffer.length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'RESOLUTION_PHOTO_REQUIRED',
      message: 'Uploaded photo file could not be read.'
    };
  }

  // Check embedded EXIF GPS tags if present in JPEG
  const exifGps = extractExifGps(resBuffer);
  let exifDistanceMeters = null;
  if (exifGps && Number.isFinite(issueLat) && Number.isFinite(issueLng)) {
    exifDistanceMeters = haversineMeters(issueLat, issueLng, exifGps.lat, exifGps.lng);
    if (exifDistanceMeters > RESOLUTION_GEO_RADIUS_METERS) {
      return {
        ok: false,
        status: 422,
        code: 'EXIF_GEOTAG_MISMATCH',
        distanceMeters: Math.round(exifDistanceMeters),
        exifGps,
        message: `Photo EXIF GPS coordinates (${exifGps.lat.toFixed(5)}, ${exifGps.lng.toFixed(5)}) are ${Math.round(exifDistanceMeters)}m away from the complaint location. Only photos captured at the complaint site are accepted.`
      };
    }
  }

  // Load original citizen complaint photo(s) for visual site + issue continuity check
  const beforeUrls = parseImageUrls(issueEnriched.image_urls, issueEnriched.image_url).slice(0, 3);
  const originalImages = [];
  for (const url of beforeUrls) {
    if (!url || !url.startsWith('/uploads/')) continue;
    const origPath = path.join(uploadsDir, path.basename(url));
    const origBuf = await fs.promises.readFile(origPath).catch(() => null);
    if (origBuf) {
      const ext = path.extname(origPath).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      originalImages.push({ buffer: origBuf, mimeType: mime });
    }
  }

  const audit = await verifyResolutionEvidence({
    resolutionImage: {
      buffer: resBuffer,
      mimeType: resolutionFile.mimetype || 'image/jpeg',
      filename: resolutionFile.originalname || ''
    },
    originalImages,
    category: issueEnriched.category,
    title: issueEnriched.title,
    description: issueEnriched.description,
    area: issueEnriched.area,
    landmark: issueEnriched.landmark,
    resolutionRemarks
  });

  if (!audit.approved) {
    return {
      ok: false,
      status: 422,
      code: 'INVALID_RESOLUTION_EVIDENCE',
      visualFindings: audit.visualFindings || '',
      message: audit.reason || 'Uploaded photo does not match the complaint site or resolved issue.'
    };
  }

  return {
    ok: true,
    resLat,
    resLng,
    distanceMeters,
    exifGps,
    exifDistanceMeters,
    audit
  };
}

app.post('/api/ai/verify-resolution', uploadResolution, async (req, res) => {
  const resolutionFile = req.file || null;
  try {
    const { issueId, resolution_lat, resolution_lng, resolution_remarks = '' } = req.body || {};
    if (!issueId) {
      await cleanupUploadedFiles(resolutionFile);
      return res.status(400).json({ success: false, message: 'issueId or tracking_id is required.' });
    }

    const existing = await findSupabaseComplaint(issueId);
    if (!existing) {
      await cleanupUploadedFiles(resolutionFile);
      return res.status(404).json({ success: false, message: 'Complaint not found.' });
    }

    const existingEnriched = enrichComplaint(existing);
    const check = await validateResolutionEvidence({
      issueEnriched: existingEnriched,
      resolutionFile,
      resolutionLat: resolution_lat,
      resolutionLng: resolution_lng,
      resolutionRemarks: resolution_remarks
    });

    await cleanupUploadedFiles(resolutionFile);

    if (!check.ok) {
      return res.status(check.status).json({
        success: false,
        verified: false,
        code: check.code,
        message: check.message,
        visualFindings: check.visualFindings || '',
        distanceMeters: check.distanceMeters ?? null
      });
    }

    return res.json({
      success: true,
      verified: true,
      distanceMeters: check.distanceMeters !== null ? Math.round(check.distanceMeters) : null,
      exifMatched: Boolean(check.exifGps),
      visualFindings: check.audit.visualFindings || '',
      reason: check.audit.reason,
      provider: check.audit.provider
    });
  } catch (err) {
    await cleanupUploadedFiles(resolutionFile);
    return res.status(500).json({ success: false, verified: false, error: err.message });
  }
});

// -----------------------------------------------------------------------------
// 2. VOICE NOTE UPLOAD ENDPOINT (as called by ReportIssue.jsx)
// -----------------------------------------------------------------------------
app.post('/uploadVoice', upload.single('voiceNote'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No voice file received' });
    }

    const audioUrl = `/uploads/${req.file.filename}`;
    res.json({
      success: true,
      audioUrl,
      filename: req.file.filename,
      message: 'Voice note uploaded and processed successfully'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// -----------------------------------------------------------------------------
// 3. REPORT ISSUE ENDPOINT (Called by ReportIssue.jsx)
// -----------------------------------------------------------------------------
app.post('/report', uploadFields, async (req, res) => {
  try {
    const {
      description = '',
      location = '',
      landmark = '',
      area = '',
      lat = null,
      lng = null,
      reporter_name = 'Citizen',
      reporter_phone = '9125900756',
      userUrgency = '',
      audioTranscript = ''
    } = req.body;

    const imageFiles = (req.files && req.files['image'] ? req.files['image'] : []).slice(0, MAX_IMAGES_PER_REPORT);
    const voiceFile = req.files && req.files['voiceNote'] ? req.files['voiceNote'][0] : null;

    const imageUrls = imageFiles.map((file) => `/uploads/${file.filename}`);
    const imageUrl = imageUrls[0] || null;
    const audioUrl = voiceFile ? `/uploads/${voiceFile.filename}` : null;

    const [images, audioBuffer] = await Promise.all([
      readUploadedImages(imageFiles),
      readUploadedBuffer(voiceFile)
    ]);

    // Run Multimodal AI Engine Analysis (with automatic offline fallback)
    const aiResult = await analyzeCivicReport({
      images,
      imageFilename: imageFiles.map((f) => f.originalname).join(' '),
      audioBuffer,
      audioMimeType: voiceFile?.mimetype || '',
      audioFilename: voiceFile?.originalname || '',
      description,
      audioTranscript,
      landmark,
      area
    });

    if (aiResult.isValidCivicIssue === false || !aiResult.routing) {
      await cleanupUploadedFiles(...imageFiles, voiceFile);
      return res.status(422).json({
        success: false,
        rejected: true,
        code: 'OUT_OF_SCOPE_ISSUE',
        message:
          aiResult.rejectionReason ||
          'This does not fall under any municipal department. Please check the image you uploaded.',
        analysis: aiResult
      });
    }

    const effectiveDescription = description.trim()
      ? description
      : (aiResult.transcript || description);

    const category = aiResult.category;
    // User can manually set urgency or accept AI priority
    const priority = userUrgency || aiResult.priority;
    const department_id = aiResult.routing.department_id;
    const department_name = aiResult.routing.department_name;

    const rawLat = Number.parseFloat(lat);
    const rawLng = Number.parseFloat(lng);
    const parsedLat = Number.isFinite(rawLat) ? rawLat : DEFAULT_LAT;
    const parsedLng = Number.isFinite(rawLng) ? rawLng : DEFAULT_LNG;

    const title = effectiveDescription.length > 50
      ? effectiveDescription.substring(0, 47) + '...'
      : (effectiveDescription || `Reported ${category} issue near ${area || landmark || 'city'}`);

    // Insert into Supabase (primary database) with collision-safe tracking_id retry
    let tracking_id = generateTrackingId();
    let supaComplaint = null;
    let lastSupaError = null;

    for (let attempt = 0; attempt < 5; attempt++) {
      const { data, error } = await supabase
        .from('complaints')
        .insert([{
          tracking_id,
          title,
          description: effectiveDescription,
          category,
          priority,
          status: 'pending',
          landmark: landmark || '',
          area: area || '',
          image_url: imageUrl || '',
          reporter_name,
          reporter_phone
        }])
        .select()
        .single();

      if (!error && data) {
        supaComplaint = data;
        break;
      }

      lastSupaError = error;
      if (error && error.code === '23505') {
        tracking_id = generateTrackingId();
        continue;
      }
      break;
    }

    if (!supaComplaint) {
      await cleanupUploadedFiles(...imageFiles, voiceFile);
      return res.status(502).json({
        success: false,
        message: 'Failed to save complaint to Supabase',
        error: lastSupaError?.message || 'Supabase insert failed'
      });
    }

    const localMeta = ensureLocalIssueMetadata(supaComplaint, {
      lat: parsedLat,
      lng: parsedLng,
      location_address: location || `${area}, ${landmark}`,
      image_urls: imageUrls,
      audio_url: audioUrl,
      ai_confidence: aiResult.confidence,
      ai_tags: aiResult.tags,
      ai_analysis: aiResult.aiAnalysis,
      department_id,
      department_name
    });

    const issueId = localMeta.id;

    // Create Activity Log
    db.prepare(`
      INSERT INTO activity_logs (issue_id, action, actor, notes)
      VALUES (?, 'Issue Reported & Auto-Routed', 'Eco-Saathi AI Engine', ?)
    `).run(issueId, aiResult.routing.routing_rule);

    // Group duplicate reports at the same location for the same problem and escalate priority
    await syncIssueClusters({ newIssueId: issueId });
    const latestSupaComplaint = await findSupabaseComplaint(supaComplaint.tracking_id).catch(() => supaComplaint);
    const enrichedIssue = enrichComplaint(latestSupaComplaint || supaComplaint);

    // Create Notification for Citizen
    db.prepare(`
      INSERT INTO notifications (user_phone, role, issue_id, title, message, type)
      VALUES (?, 'citizen', ?, 'Issue Reported Successfully', ?, 'info')
    `).run(
      reporter_phone,
      issueId,
      `Your report ${tracking_id} has been submitted and auto-routed to ${department_name}. Estimated SLA: ${aiResult.routing.sla_hours}h.`
    );

    // Create Notification for Department Admin
    db.prepare(`
      INSERT INTO notifications (user_phone, role, issue_id, title, message, type)
      VALUES (?, 'dept_admin', ?, 'New Civic Issue Assigned', ?, 'urgent')
    `).run(
      department_id.toString(),
      issueId,
      `New ${enrichedIssue.priority} priority ${category} issue (${tracking_id}) assigned to your department at ${area || landmark}.`
    );

    res.status(201).json({
      success: true,
      message: 'Issue reported and auto-routed successfully!',
      issue: {
        ...enrichedIssue,
        ai_confidence: aiResult.confidence,
        ai_mode: aiResult.mode,
        ai_provider: aiResult.provider,
        transcript: aiResult.transcript || '',
        visualFindings: aiResult.visualFindings || '',
        sla_hours: aiResult.routing.sla_hours
      }
    });
  } catch (err) {
    console.error('Error reporting issue:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Also support JSON /api/issues endpoint
app.post('/api/issues', (req, res) => {
  // Redirect to handler or process JSON
  req.url = '/report';
  app.handle(req, res);
});

// -----------------------------------------------------------------------------
// 4. GET ALL ISSUES WITH FILTERS
// -----------------------------------------------------------------------------
app.get('/api/issues', async (req, res) => {
  try {
    const { department_id, status, priority, category, search, phone } = req.query;

    let query = supabase
      .from('complaints')
      .select('*')
      .order('id', { ascending: false });

    if (department_id) {
      const deptCategories = getDepartmentCategories(department_id);
      if (deptCategories.length === 0) {
        return res.json({ success: true, count: 0, issues: [] });
      }
      query = query.in('category', deptCategories);
    }
    if (status && status !== 'all') {
      query = query.eq('status', String(status).toLowerCase());
    }
    if (priority && priority !== 'all') {
      query = query.eq('priority', priority);
    }
    if (category && category !== 'all') {
      query = query.eq('category', String(category).toLowerCase());
    }
    if (phone) {
      query = query.eq('reporter_phone', String(phone));
    }

    const { data, error } = await query;
    if (error) {
      return res.status(502).json({ success: false, error: error.message });
    }

    let rows = data || [];
    if (search && String(search).trim()) {
      const q = String(search).trim().toLowerCase();
      rows = rows.filter((r) =>
        (r.title && r.title.toLowerCase().includes(q)) ||
        (r.description && r.description.toLowerCase().includes(q)) ||
        (r.tracking_id && r.tracking_id.toLowerCase().includes(q)) ||
        (r.area && r.area.toLowerCase().includes(q))
      );
    }

    const metaMap = getLocalMetadataMap(rows.map((r) => r.tracking_id));
    const siblingsMap = getClusterSiblingsMap();
    const issues = rows
      .map((row) => enrichComplaint(row, metaMap, siblingsMap))
      .sort((a, b) => {
        const activeA = a.status !== 'resolved' && a.status !== 'rejected' ? 1 : 0;
        const activeB = b.status !== 'resolved' && b.status !== 'rejected' ? 1 : 0;
        if (activeA !== activeB) return activeB - activeA;

        const clusterA = (a.cluster_count || 1) > 1 ? a.cluster_count : 0;
        const clusterB = (b.cluster_count || 1) > 1 ? b.cluster_count : 0;
        if (clusterA !== clusterB) return clusterB - clusterA;

        const leadA = a.is_cluster_lead ? 1 : 0;
        const leadB = b.is_cluster_lead ? 1 : 0;
        if (leadA !== leadB) return leadB - leadA;

        const prioRank = (p) => (p === 'High' ? 3 : p === 'Medium' ? 2 : 1);
        const prioDiff = prioRank(b.priority) - prioRank(a.priority);
        if (prioDiff !== 0) return prioDiff;

        return (b.id || 0) - (a.id || 0);
      });

    res.json({ success: true, count: issues.length, issues });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// -----------------------------------------------------------------------------
// 5. GET SINGLE ISSUE DETAILS & TIMELINE
// -----------------------------------------------------------------------------
app.get('/api/issues/:id', async (req, res) => {
  try {
    const complaint = await findSupabaseComplaint(req.params.id);
    if (!complaint) {
      return res.status(404).json({ success: false, message: 'Issue not found' });
    }

    const issue = enrichComplaint(complaint);
    const localMeta = db.prepare('SELECT id FROM issues WHERE tracking_id = ?').get(complaint.tracking_id);
    const timeline = localMeta
      ? db.prepare('SELECT * FROM activity_logs WHERE issue_id = ? ORDER BY id ASC').all(localMeta.id)
      : [];

    res.json({ success: true, issue, timeline });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// -----------------------------------------------------------------------------
// 5B. CITIZEN-ONLY EDIT & DELETE COMPLAINT (Strictly for Complaint Owner, NOT Admin/Superadmin)
// -----------------------------------------------------------------------------
app.patch('/api/issues/:id/citizen-edit', uploadFields, async (req, res) => {
  const newImageFiles = (req.files && req.files['image'] ? req.files['image'] : []).slice(0, MAX_IMAGES_PER_REPORT);
  try {
    const {
      reporter_phone,
      role = 'citizen',
      description,
      area,
      landmark,
      priority,
      keptImageUrls,
      imagesEdited
    } = req.body || {};

    if (role === 'dept_admin' || role === 'superadmin') {
      await cleanupUploadedFiles(...newImageFiles);
      return res.status(403).json({
        success: false,
        message: 'Admins and Super Admins cannot edit citizen complaints. Only the citizen reporter can edit.'
      });
    }

    const cleanPhone = String(reporter_phone || '').trim();
    if (!cleanPhone) {
      await cleanupUploadedFiles(...newImageFiles);
      return res.status(401).json({
        success: false,
        message: 'Citizen phone verification is required to edit a complaint.'
      });
    }

    const existing = await findSupabaseComplaint(req.params.id);
    if (!existing) {
      await cleanupUploadedFiles(...newImageFiles);
      return res.status(404).json({ success: false, message: 'Complaint not found.' });
    }

    if (String(existing.reporter_phone || '').trim() !== cleanPhone) {
      await cleanupUploadedFiles(...newImageFiles);
      return res.status(403).json({
        success: false,
        message: 'Access denied: you can edit only your own submitted complaints.'
      });
    }

    const currentStatus = String(existing.status || 'pending').toLowerCase();
    if (currentStatus === 'resolved' || currentStatus === 'rejected') {
      await cleanupUploadedFiles(...newImageFiles);
      return res.status(409).json({
        success: false,
        message: `Cannot edit a complaint that is already ${currentStatus}.`
      });
    }

    const nextDescription = description !== undefined ? String(description).trim() : (existing.description || '');
    if (!nextDescription) {
      await cleanupUploadedFiles(...newImageFiles);
      return res.status(400).json({ success: false, message: 'Complaint description cannot be empty.' });
    }

    const nextArea = area !== undefined ? String(area).trim() : (existing.area || '');
    const nextLandmark = landmark !== undefined ? String(landmark).trim() : (existing.landmark || '');
    const allowedPriorities = new Set(['Low', 'Medium', 'High']);
    const nextPriority = allowedPriorities.has(priority) ? priority : (existing.priority || 'Medium');
    const nextTitle = nextDescription.length > 50
      ? nextDescription.substring(0, 47) + '...'
      : nextDescription;
    const nowIso = new Date().toISOString();

    const existingEnriched = enrichComplaint(existing);
    const existingUrls = parseImageUrls(existingEnriched.image_urls, existingEnriched.image_url);

    let finalImageUrls = existingUrls;
    const shouldUpdateImages =
      newImageFiles.length > 0 ||
      imagesEdited === 'true' ||
      imagesEdited === true ||
      keptImageUrls !== undefined;

    if (shouldUpdateImages) {
      let parsedKept = [];
      if (Array.isArray(keptImageUrls)) {
        parsedKept = keptImageUrls.filter(Boolean);
      } else if (typeof keptImageUrls === 'string' && keptImageUrls.trim()) {
        try {
          const decoded = JSON.parse(keptImageUrls);
          if (Array.isArray(decoded)) parsedKept = decoded.filter(Boolean);
        } catch {
          parsedKept = [];
        }
      }
      // Only allow keeping URLs that actually belonged to this complaint
      const existingSet = new Set(existingUrls);
      const validKept = parsedKept.filter((u) => existingSet.has(u));

      if (validKept.length + newImageFiles.length > MAX_IMAGES_PER_REPORT) {
        await cleanupUploadedFiles(...newImageFiles);
        return res.status(400).json({
          success: false,
          message: `You can attach at most ${MAX_IMAGES_PER_REPORT} photos per complaint.`
        });
      }

      if (newImageFiles.length > 0) {
        const uploadedImages = await readUploadedImages(newImageFiles);
        const aiCheck = await analyzeCivicReport({
          images: uploadedImages,
          imageFilename: newImageFiles.map((f) => f.originalname).join(' '),
          description: nextDescription,
          landmark: nextLandmark,
          area: nextArea
        });

        if (aiCheck.isValidCivicIssue === false || !aiCheck.routing) {
          await cleanupUploadedFiles(...newImageFiles);
          return res.status(422).json({
            success: false,
            rejected: true,
            code: 'OUT_OF_SCOPE_ISSUE',
            message:
              aiCheck.rejectionReason ||
              'Uploaded photo does not fall under any municipal department. Please check the image you uploaded.'
          });
        }
      }

      const newUploadedUrls = newImageFiles.map((f) => `/uploads/${f.filename}`);
      finalImageUrls = [...validKept, ...newUploadedUrls].slice(0, MAX_IMAGES_PER_REPORT);
    }

    const nextPrimaryImageUrl = finalImageUrls[0] || '';

    const { data: updatedComplaint, error } = await supabase
      .from('complaints')
      .update({
        title: nextTitle,
        description: nextDescription,
        area: nextArea,
        landmark: nextLandmark,
        priority: nextPriority,
        image_url: nextPrimaryImageUrl,
        updated_at: nowIso
      })
      .eq('id', existing.id)
      .select()
      .single();

    if (error || !updatedComplaint) {
      await cleanupUploadedFiles(...newImageFiles);
      return res.status(502).json({
        success: false,
        message: 'Failed to update complaint in Supabase',
        error: error?.message
      });
    }

    const localRow = db.prepare('SELECT * FROM issues WHERE tracking_id = ?').get(existing.tracking_id);
    if (localRow) {
      const nextAddress = [nextArea, nextLandmark].filter(Boolean).join(', ');
      db.prepare(`
        UPDATE issues
        SET title = ?, description = ?, area = ?, landmark = ?, location_address = ?, priority = ?, image_url = ?, image_urls = ?, updated_at = ?
        WHERE id = ?
      `).run(
        nextTitle,
        nextDescription,
        nextArea,
        nextLandmark,
        nextAddress,
        nextPriority,
        nextPrimaryImageUrl || null,
        JSON.stringify(finalImageUrls),
        nowIso,
        localRow.id
      );

      db.prepare(`
        INSERT INTO activity_logs (issue_id, action, actor, notes)
        VALUES (?, 'Edited by Citizen', ?, ?)
      `).run(
        localRow.id,
        existing.reporter_name || 'Citizen',
        shouldUpdateImages
          ? 'Complaint details and photos updated by the reporting citizen.'
          : 'Complaint details updated by the reporting citizen.'
      );
    }

    // Remove old files that were deleted during edit
    if (shouldUpdateImages) {
      const finalSet = new Set(finalImageUrls);
      const removedUrls = existingUrls.filter(
        (u) => !finalSet.has(u) && typeof u === 'string' && u.startsWith('/uploads/') && !u.endsWith('.svg')
      );
      await Promise.all(
        removedUrls.map((u) => fs.promises.unlink(path.join(uploadsDir, path.basename(u))).catch(() => {}))
      );
    }

    await syncIssueClusters();
    const refreshed = await findSupabaseComplaint(existing.tracking_id).catch(() => updatedComplaint);

    res.json({
      success: true,
      message: 'Your complaint has been updated.',
      issue: enrichComplaint(refreshed || updatedComplaint)
    });
  } catch (err) {
    await cleanupUploadedFiles(...newImageFiles);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/issues/:id/citizen-delete', async (req, res) => {
  try {
    const reporterPhone = req.body?.reporter_phone || req.query?.reporter_phone;
    const role = req.body?.role || req.query?.role || 'citizen';

    if (role === 'dept_admin' || role === 'superadmin') {
      return res.status(403).json({
        success: false,
        message: 'Admins and Super Admins cannot delete citizen complaints. Only the citizen reporter can delete.'
      });
    }

    const cleanPhone = String(reporterPhone || '').trim();
    if (!cleanPhone) {
      return res.status(401).json({
        success: false,
        message: 'Citizen phone verification is required to delete a complaint.'
      });
    }

    const existing = await findSupabaseComplaint(req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Complaint not found.' });
    }

    if (String(existing.reporter_phone || '').trim() !== cleanPhone) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: you can delete only your own submitted complaints.'
      });
    }

    const localRow = db.prepare('SELECT * FROM issues WHERE tracking_id = ?').get(existing.tracking_id);

    const { error } = await supabase
      .from('complaints')
      .delete()
      .eq('id', existing.id);

    if (error) {
      return res.status(502).json({
        success: false,
        message: 'Failed to delete complaint from Supabase',
        error: error.message
      });
    }

    const mediaToDelete = [];
    if (localRow) {
      const urls = [
        ...parseImageUrls(localRow.image_urls, localRow.image_url),
        localRow.audio_url,
        localRow.resolution_image_url
      ].filter((u) => typeof u === 'string' && u.startsWith('/uploads/') && !u.endsWith('.svg'));

      for (const u of urls) {
        mediaToDelete.push(path.join(uploadsDir, path.basename(u)));
      }

      db.prepare('DELETE FROM activity_logs WHERE issue_id = ?').run(localRow.id);
      db.prepare('DELETE FROM notifications WHERE issue_id = ?').run(localRow.id);
      db.prepare('DELETE FROM issues WHERE id = ?').run(localRow.id);
    }

    await Promise.all(mediaToDelete.map((p) => fs.promises.unlink(p).catch(() => {})));
    await syncIssueClusters();

    res.json({
      success: true,
      message: `Complaint ${existing.tracking_id} deleted successfully.`
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// -----------------------------------------------------------------------------
// 6. UPDATE ISSUE STATUS (Accept, In-Progress, Resolve, Reject)
// -----------------------------------------------------------------------------
const ALLOWED_STAGE_TRANSITIONS = {
  pending: ['accepted', 'rejected'],
  accepted: ['in-progress', 'rejected'],
  'in-progress': ['resolved', 'rejected'],
  resolved: [],
  rejected: []
};

function getStageSequenceWarning(currentStatus, targetStatus) {
  if (currentStatus === 'resolved') {
    return 'This complaint is already resolved and closed.';
  }
  if (currentStatus === 'rejected') {
    return 'This complaint has already been rejected.';
  }
  if (currentStatus === targetStatus) {
    return `Stage already completed: complaint is currently "${currentStatus}".`;
  }
  if (currentStatus === 'pending' && targetStatus === 'in-progress') {
    return 'Please follow the sequence: click "Accept Task" before marking "In-Progress".';
  }
  if (currentStatus === 'pending' && targetStatus === 'resolved') {
    return 'Please follow the sequence: complete "Accept Task" and "Mark In-Progress" before "Resolve & Close".';
  }
  if (currentStatus === 'accepted' && targetStatus === 'resolved') {
    return 'Please follow the sequence: click "Mark In-Progress" before "Resolve & Close".';
  }
  if (currentStatus === 'in-progress' && targetStatus === 'accepted') {
    return 'Stage already completed: "Accept Task" is done. Proceed to "Resolve & Close".';
  }
  return `Invalid stage jump from "${currentStatus}" to "${targetStatus}". Follow sequence: Accept Task -> Mark In-Progress -> Resolve & Close.`;
}

app.patch('/api/issues/:id/status', uploadResolution, async (req, res) => {
  const resolutionFile = req.file || null;
  try {
    const {
      status,
      assigned_staff,
      rejection_reason,
      resolution_remarks,
      resolution_lat,
      resolution_lng,
      actor = 'Department Staff'
    } = req.body || {};
    const normalizedStatus = String(status || '').trim().toLowerCase();

    if (!ALLOWED_STATUSES.has(normalizedStatus)) {
      await cleanupUploadedFiles(resolutionFile);
      return res.status(400).json({
        success: false,
        message: `Invalid status "${status}". Allowed values: ${Array.from(ALLOWED_STATUSES).join(', ')}.`
      });
    }

    if (normalizedStatus === 'rejected' && !String(rejection_reason || '').trim()) {
      await cleanupUploadedFiles(resolutionFile);
      return res.status(400).json({
        success: false,
        message: 'A rejection_reason is required when rejecting an issue.'
      });
    }

    const existing = await findSupabaseComplaint(req.params.id);
    if (!existing) {
      await cleanupUploadedFiles(resolutionFile);
      return res.status(404).json({ success: false, message: 'Issue not found' });
    }

    const currentStatus = String(existing.status || 'pending').trim().toLowerCase();
    const allowedNext = ALLOWED_STAGE_TRANSITIONS[currentStatus] || [];
    if (!allowedNext.includes(normalizedStatus)) {
      await cleanupUploadedFiles(resolutionFile);
      return res.status(409).json({
        success: false,
        code: 'INVALID_STAGE_SEQUENCE',
        currentStatus,
        targetStatus: normalizedStatus,
        message: getStageSequenceWarning(currentStatus, normalizedStatus)
      });
    }

    let resolutionProofExtra = {};
    let distanceMeters = null;

    if (normalizedStatus === 'resolved') {
      const existingEnriched = enrichComplaint(existing);
      const check = await validateResolutionEvidence({
        issueEnriched: existingEnriched,
        resolutionFile,
        resolutionLat: resolution_lat,
        resolutionLng: resolution_lng,
        resolutionRemarks: resolution_remarks || ''
      });

      if (!check.ok) {
        await cleanupUploadedFiles(resolutionFile);
        return res.status(check.status).json({
          success: false,
          code: check.code,
          distanceMeters: check.distanceMeters ?? null,
          visualFindings: check.visualFindings || '',
          message: check.message
        });
      }

      distanceMeters = check.distanceMeters;
      const distLabel = distanceMeters !== null ? `${Math.round(distanceMeters)}m from site` : 'geotag verified';
      const exifNote = check.exifGps ? ' EXIF GPS matched.' : '';
      resolutionProofExtra = {
        resolution_image_url: `/uploads/${resolutionFile.filename}`,
        resolution_lat: check.resLat,
        resolution_lng: check.resLng,
        resolution_ai_verification: `[${check.audit.provider}] (${distLabel}${exifNote}) ${check.audit.visualFindings ? `${check.audit.visualFindings} ` : ''}${check.audit.reason}`
      };
    } else if (resolutionFile) {
      await cleanupUploadedFiles(resolutionFile);
    }

    const { data: updatedComplaint, error } = await supabase
      .from('complaints')
      .update({
        status: normalizedStatus,
        updated_at: new Date().toISOString()
      })
      .eq('id', existing.id)
      .select()
      .single();

    if (error || !updatedComplaint) {
      await cleanupUploadedFiles(resolutionFile);
      return res.status(502).json({
        success: false,
        message: 'Failed to update complaint status in Supabase',
        error: error?.message
      });
    }

    const localMeta = ensureLocalIssueMetadata(updatedComplaint, {
      assigned_staff: assigned_staff !== undefined ? assigned_staff : undefined,
      rejection_reason: rejection_reason !== undefined ? rejection_reason : undefined,
      resolution_remarks: resolution_remarks !== undefined ? resolution_remarks : undefined,
      ...resolutionProofExtra
    });

    await syncIssueClusters();

    // Record activity log
    let notes = `Status updated to ${normalizedStatus}.`;
    if (normalizedStatus === 'accepted') notes = `Accepted by department. Assigned to: ${assigned_staff || 'Field Crew'}.`;
    if (normalizedStatus === 'rejected') notes = `Rejected. Reason: ${rejection_reason}`;
    if (normalizedStatus === 'resolved') {
      const distText = distanceMeters !== null ? ` Geotag verified (${Math.round(distanceMeters)}m from site).` : '';
      notes = `Resolved with proof photo.${distText} Remarks: ${resolution_remarks || 'Inspection and corrective action completed.'}`;
    }

    db.prepare(`
      INSERT INTO activity_logs (issue_id, action, actor, notes)
      VALUES (?, ?, ?, ?)
    `).run(localMeta.id, `Status: ${normalizedStatus.toUpperCase()}`, actor, notes);

    // Notify citizen
    db.prepare(`
      INSERT INTO notifications (user_phone, role, issue_id, title, message, type)
      VALUES (?, 'citizen', ?, ?, ?, ?)
    `).run(
      updatedComplaint.reporter_phone || '',
      localMeta.id,
      `Issue ${updatedComplaint.tracking_id} Status: ${normalizedStatus.toUpperCase()}`,
      `Your report "${updatedComplaint.title}" is now marked as ${normalizedStatus}. ${notes}`,
      normalizedStatus === 'resolved' ? 'status_change' : 'info'
    );

    res.json({
      success: true,
      message: `Issue status updated to ${normalizedStatus}`,
      issue: enrichComplaint(updatedComplaint)
    });
  } catch (err) {
    await cleanupUploadedFiles(resolutionFile);
    res.status(500).json({ success: false, error: err.message });
  }
});

// -----------------------------------------------------------------------------
// 7. ANALYTICS & INSIGHTS (Super Admin Global Overview)
// -----------------------------------------------------------------------------
app.get('/api/analytics/overview', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('complaints')
      .select('id, status, category, priority, created_at');

    if (error) {
      return res.status(502).json({ success: false, error: error.message });
    }

    const rows = data || [];
    const total = rows.length;
    const pending = rows.filter((r) => r.status === 'pending').length;
    const inProgress = rows.filter((r) => r.status === 'in-progress' || r.status === 'accepted').length;
    const resolved = rows.filter((r) => r.status === 'resolved').length;
    const resolutionRate = total > 0 ? `${Math.round((resolved / total) * 100)}%` : '0%';

    const categoryNames = {
      garbage: 'Garbage & Waste',
      pothole: 'Pothole & Roads',
      streetlight: 'Street Lights',
      water_leak: 'Water Works',
      sewage: 'Sewage & Drain',
      traffic_signal: 'Traffic Signals',
      tree: 'Trees & Parks'
    };

    const categoryCounts = new Map();
    const priorityCounts = new Map();
    for (const r of rows) {
      const cat = r.category || 'general';
      categoryCounts.set(cat, (categoryCounts.get(cat) || 0) + 1);
      const prio = r.priority || 'Medium';
      priorityCounts.set(prio, (priorityCounts.get(prio) || 0) + 1);
    }

    const pieData = Array.from(categoryCounts.entries()).map(([cat, count]) => ({
      name: categoryNames[cat] || cat,
      value: count
    }));

    const monthlyData = computeMonthlySeries(rows);
    const priorityBreakdown = Array.from(priorityCounts.entries()).map(([priority, count]) => ({
      priority,
      count
    }));

    res.json({
      success: true,
      stats: [
        { label: 'Total Issues', value: total },
        { label: 'Pending Issues', value: pending },
        { label: 'In-Progress', value: inProgress },
        { label: 'Resolved Issues', value: resolved },
        { label: 'Resolution Rate', value: resolutionRate }
      ],
      pieData,
      monthlyData,
      priorityBreakdown
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// -----------------------------------------------------------------------------
// 8. DEPARTMENTS CRUD & STATS
// -----------------------------------------------------------------------------
app.get('/api/departments', async (req, res) => {
  try {
    const departments = db.prepare('SELECT * FROM departments WHERE active = 1').all();
    const { data: complaints, error } = await supabase
      .from('complaints')
      .select('category, status');

    if (error) {
      return res.status(502).json({ success: false, error: error.message });
    }

    const rows = complaints || [];
    const deptsWithStats = departments.map((d) => {
      const catKey = String(d.category_key || '').toLowerCase();
      const matching = rows.filter((c) => String(c.category || '').toLowerCase() === catKey);
      return {
        ...d,
        totalIssues: matching.length,
        pendingIssues: matching.filter((c) => c.status === 'pending').length,
        resolvedIssues: matching.filter((c) => c.status === 'resolved').length
      };
    });

    res.json({ success: true, departments: deptsWithStats });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/departments', (req, res) => {
  try {
    const { name, category_key, head, phone, email, zone, sla_hours = 24 } = req.body;
    const stmt = db.prepare(`
      INSERT INTO departments (name, category_key, head, phone, email, zone, sla_hours)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(name, category_key || 'general', head, phone, email, zone, sla_hours);
    res.status(201).json({ success: true, id: Number(result.lastInsertRowid), message: 'Department created successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// -----------------------------------------------------------------------------
// 9. ADMINS / STAFF MANAGEMENT
// -----------------------------------------------------------------------------
app.get('/api/admin/admins', (req, res) => {
  try {
    const admins = db.prepare(`
      SELECT u.id, u.name, u.email, u.phone, u.role, d.name as department, d.id as department_id
      FROM users u
      LEFT JOIN departments d ON u.department_id = d.id
      WHERE u.role IN ('dept_admin', 'superadmin')
    `).all();
    res.json({ success: true, admins });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/create-admin', (req, res) => {
  try {
    const { name, email, phone, password = 'password123', department_id, department } = req.body;

    let deptId = department_id;
    if (!deptId && department) {
      const foundDept = db.prepare('SELECT id FROM departments WHERE name LIKE ?').get(`%${department}%`);
      if (foundDept) deptId = foundDept.id;
    }

    const stmt = db.prepare(`
      INSERT INTO users (name, email, phone, role, department_id, password)
      VALUES (?, ?, ?, 'dept_admin', ?, ?)
    `);
    const info = stmt.run(name, email, phone, deptId || 1, password);

    res.status(201).json({
      success: true,
      message: 'Department admin created successfully',
      admin: { id: Number(info.lastInsertRowid), name, email, phone, department_id: deptId }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// -----------------------------------------------------------------------------
// 10. AUTHENTICATION & LOGIN
// -----------------------------------------------------------------------------
app.get('/api/citizens/lookup', async (req, res) => {
  try {
    const phone = String(req.query.phone || '').trim();
    if (!phone) {
      return res.status(400).json({ success: false, message: 'Phone is required' });
    }

    const { data: citizen, error } = await supabase
      .from('citizens')
      .select('*')
      .eq('phone', phone)
      .maybeSingle();

    if (error) {
      return res.status(502).json({ success: false, error: error.message });
    }

    res.json({ success: true, citizen: citizen || null });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, username, phone, password, role } = req.body || {};
    const identifier = String(email || username || '').trim();

    if (role === 'superadmin' || identifier.toLowerCase() === 'admin@eco.com') {
      const targetEmail = identifier || 'admin@eco.com';
      const user = db
        .prepare("SELECT * FROM users WHERE LOWER(email) = LOWER(?) AND role = 'superadmin'")
        .get(targetEmail);

      if (user && user.password === password) {
        return res.json({
          success: true,
          user: { id: user.id, name: user.name, email: user.email, role: 'superadmin' }
        });
      }
      return res.status(401).json({ success: false, message: 'Invalid Super Admin credentials' });
    }

    if (role === 'dept_admin') {
      let user = db
        .prepare(`
          SELECT u.*, d.name as department_name, d.category_key as department_category
          FROM users u
          LEFT JOIN departments d ON u.department_id = d.id
          WHERE LOWER(u.email) = LOWER(?) AND u.role = 'dept_admin'
        `)
        .get(identifier);

      if (!user) {
        const deptByEmail = db
          .prepare('SELECT * FROM departments WHERE LOWER(email) = LOWER(?) LIMIT 1')
          .get(identifier);
        if (deptByEmail) {
          user = db
            .prepare(`
              SELECT u.*, d.name as department_name, d.category_key as department_category
              FROM users u
              LEFT JOIN departments d ON u.department_id = d.id
              WHERE u.department_id = ? AND u.role = 'dept_admin'
              LIMIT 1
            `)
            .get(deptByEmail.id);
        }
      }

      if (user && user.password === password) {
        return res.json({
          success: true,
          user: {
            id: user.id,
            name: user.name,
            email: user.email,
            role: 'dept_admin',
            department_id: user.department_id,
            department_name: user.department_name || 'Department',
            department_category: user.department_category || ''
          }
        });
      }
      return res.status(401).json({ success: false, message: 'Invalid Department Admin credentials' });
    }

    // Citizen login (via mobile/OTP or phone) with Supabase as primary
    if (phone) {
      const cleanPhone = String(phone).trim();
      const cleanName = String(username || 'Citizen').trim() || 'Citizen';

      const { data: supaCitizen, error: supaErr } = await supabase
        .from('citizens')
        .upsert([{ name: cleanName, phone: cleanPhone }], { onConflict: 'phone' })
        .select()
        .single();

      if (supaErr) {
        return res.status(502).json({ success: false, error: supaErr.message });
      }

      let localCitizen = db.prepare('SELECT * FROM users WHERE phone = ?').get(cleanPhone);
      if (!localCitizen) {
        db.prepare("INSERT INTO users (name, phone, role) VALUES (?, ?, 'citizen')").run(cleanName, cleanPhone);
      } else if (localCitizen.name !== cleanName) {
        db.prepare('UPDATE users SET name = ? WHERE id = ?').run(cleanName, localCitizen.id);
      }

      return res.json({
        success: true,
        user: { ...supaCitizen, role: 'citizen' }
      });
    }

    res.status(400).json({ success: false, message: 'Phone or credentials required' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// -----------------------------------------------------------------------------
// 11. NOTIFICATIONS
// -----------------------------------------------------------------------------
app.get('/api/notifications', (req, res) => {
  try {
    const { phone, role = 'citizen' } = req.query;
    let query = 'SELECT * FROM notifications WHERE 1=1';
    const params = [];

    if (phone) {
      query += ' AND user_phone = ?';
      params.push(phone);
    } else if (role) {
      query += ' AND role = ?';
      params.push(role);
    }

    query += ' ORDER BY id DESC LIMIT 20';
    const notifications = db.prepare(query).all(...params);
    res.json({ success: true, notifications });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/notifications/:id/read', (req, res) => {
  try {
    db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ?').run(Number(req.params.id));
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Multer / Upload error handler
app.use((err, req, res, next) => {
  if (err && err.name === 'MulterError') {
    const message =
      err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT'
        ? `You can upload at most ${MAX_IMAGES_PER_REPORT} photos per complaint.`
        : err.message;
    return res.status(400).json({ success: false, message });
  }
  return next(err);
});

// Start Server & cluster existing duplicate reports on startup
app.listen(PORT, () => {
  console.log(`[Eco-Saathi Server] Running on http://localhost:${PORT}`);
  syncIssueClusters().catch((err) => console.warn('Initial cluster sync warning:', err.message));
});
