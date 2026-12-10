import express from 'express';
import cors from 'cors';
import multer from 'multer';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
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

async function resolveDepartmentForCategory(category) {
  const normalized = String(category || '').trim().toLowerCase();
  try {
    const { data } = await supabase
      .from('departments')
      .select('id, name, category_key')
      .ilike('category_key', normalized)
      .limit(1)
      .maybeSingle();
    if (data) {
      return { department_id: data.id, department_name: data.name };
    }
  } catch {
    // Fall back to static CATEGORY_RULES below
  }
  const rule = CATEGORY_RULES.find((r) => r.category === normalized) || CATEGORY_RULES[0];
  return { department_id: rule.department_id, department_name: rule.name };
}

async function getDepartmentCategories(departmentId) {
  const idNum = Number(departmentId);
  if (!Number.isFinite(idNum)) return [];
  const cats = new Set();
  try {
    const { data: deptRows } = await supabase
      .from('departments')
      .select('category_key')
      .eq('id', idNum);
    for (const row of deptRows || []) {
      if (row.category_key) cats.add(row.category_key.toLowerCase());
    }
  } catch {
    // Fall back to static rules
  }
  for (const rule of CATEGORY_RULES) {
    if (rule.department_id === idNum) cats.add(rule.category);
  }
  return Array.from(cats);
}

async function getDepartmentsByCategoryMap() {
  const map = new Map();
  try {
    const { data } = await supabase
      .from('departments')
      .select('id, name, category_key');
    for (const row of data || []) {
      if (row.category_key) {
        map.set(String(row.category_key).trim().toLowerCase(), row);
      }
    }
  } catch {
    // Fallback to CATEGORY_RULES in enrichComplaint
  }
  return map;
}

async function getClusterSiblingsMap() {
  const map = new Map();
  try {
    const { data: rows } = await supabase
      .from('complaints')
      .select('tracking_id, cluster_id')
      .not('cluster_id', 'is', null)
      .order('id', { ascending: true });
    for (const r of rows || []) {
      if (!r.cluster_id) continue;
      if (!map.has(r.cluster_id)) map.set(r.cluster_id, []);
      map.get(r.cluster_id).push(r.tracking_id);
    }
  } catch {
    // Ignore cluster lookup failure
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
  const { data: allRows, error } = await supabase
    .from('complaints')
    .select('*')
    .order('id', { ascending: true });

  if (error || !Array.isArray(allRows)) {
    console.warn('Cluster sync skipped:', error?.message || 'Unable to fetch complaints');
    return;
  }

  const closedRows = allRows.filter((r) =>
    ['resolved', 'rejected'].includes(String(r.status || '').toLowerCase())
  );
  const closedResetIds = closedRows
    .filter((r) => r.cluster_id !== null || (r.cluster_count ?? 1) !== 1 || Boolean(r.is_cluster_lead))
    .map((r) => r.id);

  if (closedResetIds.length > 0) {
    await supabase
      .from('complaints')
      .update({ cluster_id: null, cluster_count: 1, is_cluster_lead: false })
      .in('id', closedResetIds);
  }

  const activeRows = allRows.filter(
    (r) => !['resolved', 'rejected'].includes(String(r.status || '').toLowerCase())
  );

  const visited = new Set();
  const pendingUpdates = [];
  let newIssueClusterInfo = null;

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
        const isLead = idx === 0;
        const alreadyHigh = String(row.priority || '').toLowerCase() === 'high';
        const escalated = alreadyHigh ? Boolean(row.priority_escalated) : true;

        if (
          row.cluster_id !== clusterId ||
          (row.cluster_count ?? 1) !== count ||
          Boolean(row.is_cluster_lead) !== isLead ||
          row.priority !== 'High' ||
          Boolean(row.priority_escalated) !== escalated
        ) {
          pendingUpdates.push({
            id: row.id,
            patch: {
              cluster_id: clusterId,
              cluster_count: count,
              is_cluster_lead: isLead,
              priority: 'High',
              priority_escalated: escalated
            }
          });
        }

        if (newIssueId && row.id === newIssueId) {
          newIssueClusterInfo = {
            cluster_id: clusterId,
            cluster_count: count,
            lead_tracking_id: lead.tracking_id,
            lead_id: lead.id,
            tracking_id: row.tracking_id,
            is_cluster_lead: isLead,
            department_id: row.department_id
          };
        }
      }
    } else {
      const single = component[0];
      if (single.cluster_id !== null || (single.cluster_count ?? 1) !== 1 || Boolean(single.is_cluster_lead)) {
        pendingUpdates.push({
          id: single.id,
          patch: {
            cluster_id: null,
            cluster_count: 1,
            is_cluster_lead: false
          }
        });
      }
    }
  }

  if (pendingUpdates.length > 0) {
    await Promise.all(
      pendingUpdates.map((item) =>
        supabase.from('complaints').update(item.patch).eq('id', item.id)
      )
    );
  }

  if (newIssueId && newIssueClusterInfo) {
    const { cluster_id, cluster_count, lead_tracking_id, tracking_id, department_id } = newIssueClusterInfo;
    await supabase.from('activity_logs').insert([{
      complaint_id: newIssueId,
      tracking_id: tracking_id || lead_tracking_id,
      action: 'Clustered & Prioritized',
      actor: 'Eco-Saathi Geo-Cluster Engine',
      notes: `Grouped into ${cluster_id} (${cluster_count} reports for the same issue within ${CLUSTER_RADIUS_METERS}m). Ticket ${lead_tracking_id} prioritized to HIGH.`
    }]);

    if (department_id) {
      await supabase.from('notifications').insert([{
        user_phone: String(department_id),
        role: 'dept_admin',
        complaint_id: newIssueId,
        title: `Cluster Hotspot Alert (${cluster_count} Reports)`,
        message: `Multiple reports received at the same location (${cluster_id}). Lead ticket ${lead_tracking_id} escalated to HIGH priority.`,
        type: 'urgent'
      }]);
    }
  }
}

function enrichComplaint(complaint, siblingsMap = null, deptByCat = null) {
  const catKey = String(complaint.category || '').trim().toLowerCase();
  const mappedDept = deptByCat ? deptByCat.get(catKey) : null;
  const rule = CATEGORY_RULES.find((r) => r.category === catKey) || CATEGORY_RULES[0];

  const primaryImageUrl = complaint.image_url || null;
  const imageUrls = parseImageUrls(complaint.image_urls, primaryImageUrl);
  const clusterId = complaint.cluster_id || null;
  const clusterCount = complaint.cluster_count || 1;
  const clusterTicketIds = clusterId && siblingsMap ? (siblingsMap.get(clusterId) || []) : [];

  return {
    ...complaint,
    priority: complaint.priority || 'Medium',
    image_url: primaryImageUrl || imageUrls[0] || '',
    image_urls: imageUrls,
    lat: complaint.lat ?? DEFAULT_LAT,
    lng: complaint.lng ?? DEFAULT_LNG,
    location_address: complaint.location_address || [complaint.area, complaint.landmark].filter(Boolean).join(', '),
    audio_url: complaint.audio_url ?? null,
    ai_confidence: complaint.ai_confidence ?? null,
    ai_tags: complaint.ai_tags ?? [],
    ai_analysis: complaint.ai_analysis ?? null,
    department_id: complaint.department_id ?? mappedDept?.id ?? rule.department_id,
    department_name: complaint.department_name || mappedDept?.name || rule.name,
    assigned_staff: complaint.assigned_staff ?? null,
    rejection_reason: complaint.rejection_reason ?? null,
    resolution_remarks: complaint.resolution_remarks ?? null,
    resolution_image_url: complaint.resolution_image_url ?? null,
    resolution_lat: complaint.resolution_lat ?? null,
    resolution_lng: complaint.resolution_lng ?? null,
    resolution_ai_verification: complaint.resolution_ai_verification ?? null,
    cluster_id: clusterId,
    cluster_count: clusterCount,
    is_cluster_lead: Boolean(complaint.is_cluster_lead),
    priority_escalated: Boolean(complaint.priority_escalated),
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
  res.json({ status: 'ok', service: 'Eco-Saathi Civic Engine', database: 'Supabase (Primary Only)', time: new Date().toISOString() });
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
    const resolvedDept = await resolveDepartmentForCategory(category);
    const department_id = aiResult.routing.department_id ?? resolvedDept.department_id;
    const department_name = aiResult.routing.department_name || resolvedDept.department_name;

    const rawLat = Number.parseFloat(lat);
    const rawLng = Number.parseFloat(lng);
    const parsedLat = Number.isFinite(rawLat) ? rawLat : DEFAULT_LAT;
    const parsedLng = Number.isFinite(rawLng) ? rawLng : DEFAULT_LNG;

    const title = effectiveDescription.length > 50
      ? effectiveDescription.substring(0, 47) + '...'
      : (effectiveDescription || `Reported ${category} issue near ${area || landmark || 'city'}`);

    // Insert full complaint record into Supabase (single primary database) with collision-safe tracking_id retry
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
          image_urls: imageUrls,
          audio_url: audioUrl,
          lat: parsedLat,
          lng: parsedLng,
          location_address: location || `${area}, ${landmark}`.replace(/^,\s*|,\s*$/g, ''),
          ai_confidence: aiResult.confidence ?? 0.92,
          ai_tags: Array.isArray(aiResult.tags) ? aiResult.tags : [],
          ai_analysis: aiResult.aiAnalysis || null,
          department_id,
          department_name,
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

    const issueId = supaComplaint.id;

    // Create Activity Log in Supabase
    await supabase.from('activity_logs').insert([{
      complaint_id: issueId,
      tracking_id,
      action: 'Issue Reported & Auto-Routed',
      actor: 'Eco-Saathi AI Engine',
      notes: aiResult.routing.routing_rule
    }]);

    // Group duplicate reports at the same location for the same problem and escalate priority
    await syncIssueClusters({ newIssueId: issueId });
    const latestSupaComplaint = await findSupabaseComplaint(supaComplaint.tracking_id).catch(() => supaComplaint);
    const siblingsMap = await getClusterSiblingsMap();
    const enrichedIssue = enrichComplaint(latestSupaComplaint || supaComplaint, siblingsMap);

    // Create Notifications for Citizen & Department Admin in Supabase
    await supabase.from('notifications').insert([
      {
        user_phone: reporter_phone,
        role: 'citizen',
        complaint_id: issueId,
        title: 'Issue Reported Successfully',
        message: `Your report ${tracking_id} has been submitted and auto-routed to ${department_name}. Estimated SLA: ${aiResult.routing.sla_hours}h.`,
        type: 'info'
      },
      {
        user_phone: department_id.toString(),
        role: 'dept_admin',
        complaint_id: issueId,
        title: 'New Civic Issue Assigned',
        message: `New ${enrichedIssue.priority} priority ${category} issue (${tracking_id}) assigned to your department at ${area || landmark}.`,
        type: 'urgent'
      }
    ]);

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
      const deptCategories = await getDepartmentCategories(department_id);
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

    const [siblingsMap, deptByCat] = await Promise.all([
      getClusterSiblingsMap(),
      getDepartmentsByCategoryMap()
    ]);
    const issues = rows
      .map((row) => enrichComplaint(row, siblingsMap, deptByCat))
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

    const [siblingsMap, deptByCat, logsRes] = await Promise.all([
      complaint.cluster_id ? getClusterSiblingsMap() : Promise.resolve(null),
      getDepartmentsByCategoryMap(),
      supabase
        .from('activity_logs')
        .select('*')
        .eq('complaint_id', complaint.id)
        .order('id', { ascending: true })
    ]);

    const issue = enrichComplaint(complaint, siblingsMap, deptByCat);
    const timeline = logsRes.error ? [] : (logsRes.data || []);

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
    const nextAddress = [nextArea, nextLandmark].filter(Boolean).join(', ');

    const { data: updatedComplaint, error } = await supabase
      .from('complaints')
      .update({
        title: nextTitle,
        description: nextDescription,
        area: nextArea,
        landmark: nextLandmark,
        location_address: nextAddress,
        priority: nextPriority,
        image_url: nextPrimaryImageUrl,
        image_urls: finalImageUrls,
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

    await supabase.from('activity_logs').insert([{
      complaint_id: existing.id,
      tracking_id: existing.tracking_id,
      action: 'Edited by Citizen',
      actor: existing.reporter_name || 'Citizen',
      notes: shouldUpdateImages
        ? 'Complaint details and photos updated by the reporting citizen.'
        : 'Complaint details updated by the reporting citizen.'
    }]);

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
    const siblingsMap = await getClusterSiblingsMap();

    res.json({
      success: true,
      message: 'Your complaint has been updated.',
      issue: enrichComplaint(refreshed || updatedComplaint, siblingsMap)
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

    const urls = [
      ...parseImageUrls(existing.image_urls, existing.image_url),
      existing.audio_url,
      existing.resolution_image_url
    ].filter((u) => typeof u === 'string' && u.startsWith('/uploads/') && !u.endsWith('.svg'));

    const mediaToDelete = urls.map((u) => path.join(uploadsDir, path.basename(u)));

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

    const updatePayload = {
      status: normalizedStatus,
      updated_at: new Date().toISOString(),
      ...resolutionProofExtra
    };
    if (assigned_staff !== undefined) updatePayload.assigned_staff = assigned_staff;
    if (rejection_reason !== undefined) updatePayload.rejection_reason = rejection_reason;
    if (resolution_remarks !== undefined) updatePayload.resolution_remarks = resolution_remarks;

    const { data: updatedComplaint, error } = await supabase
      .from('complaints')
      .update(updatePayload)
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

    await syncIssueClusters();

    // Record activity log
    let notes = `Status updated to ${normalizedStatus}.`;
    if (normalizedStatus === 'accepted') notes = `Accepted by department. Assigned to: ${assigned_staff || 'Field Crew'}.`;
    if (normalizedStatus === 'rejected') notes = `Rejected. Reason: ${rejection_reason}`;
    if (normalizedStatus === 'resolved') {
      const distText = distanceMeters !== null ? ` Geotag verified (${Math.round(distanceMeters)}m from site).` : '';
      notes = `Resolved with proof photo.${distText} Remarks: ${resolution_remarks || 'Inspection and corrective action completed.'}`;
    }

    await supabase.from('activity_logs').insert([{
      complaint_id: updatedComplaint.id,
      tracking_id: updatedComplaint.tracking_id,
      action: `Status: ${normalizedStatus.toUpperCase()}`,
      actor,
      notes
    }]);

    // Notify citizen
    await supabase.from('notifications').insert([{
      user_phone: updatedComplaint.reporter_phone || '',
      role: 'citizen',
      complaint_id: updatedComplaint.id,
      title: `Issue ${updatedComplaint.tracking_id} Status: ${normalizedStatus.toUpperCase()}`,
      message: `Your report "${updatedComplaint.title}" is now marked as ${normalizedStatus}. ${notes}`,
      type: normalizedStatus === 'resolved' ? 'status_change' : 'info'
    }]);

    const refreshed = await findSupabaseComplaint(updatedComplaint.tracking_id).catch(() => updatedComplaint);
    const siblingsMap = await getClusterSiblingsMap();

    res.json({
      success: true,
      message: `Issue status updated to ${normalizedStatus}`,
      issue: enrichComplaint(refreshed || updatedComplaint, siblingsMap)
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
    const pending = rows.filter((r) => String(r.status || '').toLowerCase() === 'pending').length;
    const inProgress = rows.filter((r) => ['in-progress', 'accepted'].includes(String(r.status || '').toLowerCase())).length;
    const resolved = rows.filter((r) => String(r.status || '').toLowerCase() === 'resolved').length;
    const active = pending + inProgress;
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

    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      stats: [
        { label: 'Total Issues', value: total },
        { label: 'Pending Issues', value: pending },
        { label: 'In-Progress', value: inProgress },
        { label: 'Resolved Issues', value: resolved },
        { label: 'Resolution Rate', value: resolutionRate }
      ],
      impact: {
        total,
        resolved,
        active,
        pending,
        inProgress,
        resolutionRate
      },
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
    const [{ data: departments, error: deptErr }, { data: complaints, error: compErr }] = await Promise.all([
      supabase.from('departments').select('*').eq('active', true).order('id', { ascending: true }),
      supabase.from('complaints').select('category, status')
    ]);

    if (deptErr) {
      return res.status(502).json({ success: false, error: deptErr.message });
    }
    if (compErr) {
      return res.status(502).json({ success: false, error: compErr.message });
    }

    const rows = complaints || [];
    const deptsWithStats = (departments || []).map((d) => {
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

app.post('/api/departments', async (req, res) => {
  try {
    const { name, category_key, head, phone, email, zone, sla_hours = 24 } = req.body;
    const { data, error } = await supabase
      .from('departments')
      .insert([{
        name,
        category_key: category_key || 'general',
        head: head || null,
        phone: phone || null,
        email: email || null,
        zone: zone || null,
        active: true,
        sla_hours: Number(sla_hours) || 24
      }])
      .select()
      .single();

    if (error || !data) {
      return res.status(502).json({ success: false, error: error?.message || 'Failed to create department' });
    }

    res.status(201).json({ success: true, id: data.id, department: data, message: 'Department created successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// -----------------------------------------------------------------------------
// 9. ADMINS / STAFF MANAGEMENT
// -----------------------------------------------------------------------------
app.get('/api/admin/admins', async (req, res) => {
  try {
    const [{ data: users, error: userErr }, { data: depts, error: deptErr }] = await Promise.all([
      supabase
        .from('users')
        .select('id, name, email, phone, role, department_id')
        .in('role', ['dept_admin', 'superadmin'])
        .order('id', { ascending: true }),
      supabase.from('departments').select('id, name')
    ]);

    if (userErr) {
      return res.status(502).json({ success: false, error: userErr.message });
    }
    if (deptErr) {
      return res.status(502).json({ success: false, error: deptErr.message });
    }

    const deptMap = new Map((depts || []).map((d) => [d.id, d.name]));
    const admins = (users || []).map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      phone: u.phone,
      role: u.role,
      department: u.department_id ? (deptMap.get(u.department_id) || null) : null,
      department_id: u.department_id
    }));

    res.json({ success: true, admins });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/create-admin', async (req, res) => {
  try {
    const { name, email, phone, password = 'password123', department_id, department } = req.body;

    let deptId = department_id ? Number(department_id) : null;
    if (!deptId && department) {
      const { data: foundDept } = await supabase
        .from('departments')
        .select('id')
        .ilike('name', `%${department}%`)
        .limit(1)
        .maybeSingle();
      if (foundDept) deptId = foundDept.id;
    }

    const { data, error } = await supabase
      .from('users')
      .insert([{
        name,
        email,
        phone: phone || null,
        role: 'dept_admin',
        department_id: deptId || 1,
        password
      }])
      .select()
      .single();

    if (error || !data) {
      return res.status(502).json({ success: false, error: error?.message || 'Failed to create department admin' });
    }

    res.status(201).json({
      success: true,
      message: 'Department admin created successfully',
      admin: { id: data.id, name: data.name, email: data.email, phone: data.phone, department_id: data.department_id }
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
      const { data: user, error } = await supabase
        .from('users')
        .select('*')
        .ilike('email', targetEmail)
        .eq('role', 'superadmin')
        .limit(1)
        .maybeSingle();

      if (error) {
        return res.status(502).json({ success: false, error: error.message });
      }
      if (user && user.password === password) {
        return res.json({
          success: true,
          user: { id: user.id, name: user.name, email: user.email, role: 'superadmin' }
        });
      }
      return res.status(401).json({ success: false, message: 'Invalid Super Admin credentials' });
    }

    if (role === 'dept_admin') {
      const { data: matchedUser, error: userErr } = await supabase
        .from('users')
        .select('*')
        .ilike('email', identifier)
        .eq('role', 'dept_admin')
        .limit(1)
        .maybeSingle();

      if (userErr) {
        return res.status(502).json({ success: false, error: userErr.message });
      }

      let user = matchedUser;
      let deptInfo = null;

      if (!user) {
        const { data: deptByEmail } = await supabase
          .from('departments')
          .select('*')
          .ilike('email', identifier)
          .limit(1)
          .maybeSingle();
        if (deptByEmail) {
          deptInfo = deptByEmail;
          const { data: deptUser } = await supabase
            .from('users')
            .select('*')
            .eq('department_id', deptByEmail.id)
            .eq('role', 'dept_admin')
            .limit(1)
            .maybeSingle();
          user = deptUser;
        }
      }

      if (user && !deptInfo && user.department_id) {
        const { data: d } = await supabase
          .from('departments')
          .select('id, name, category_key')
          .eq('id', user.department_id)
          .maybeSingle();
        deptInfo = d;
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
            department_name: deptInfo?.name || 'Department',
            department_category: deptInfo?.category_key || ''
          }
        });
      }
      return res.status(401).json({ success: false, message: 'Invalid Department Admin credentials' });
    }

    // Citizen login (via mobile/OTP or phone) with Supabase as sole primary DB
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

      const { data: existingUser } = await supabase
        .from('users')
        .select('id, name')
        .eq('phone', cleanPhone)
        .eq('role', 'citizen')
        .limit(1)
        .maybeSingle();

      if (!existingUser) {
        await supabase.from('users').insert([{ name: cleanName, phone: cleanPhone, role: 'citizen' }]);
      } else if (existingUser.name !== cleanName) {
        await supabase.from('users').update({ name: cleanName }).eq('id', existingUser.id);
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
app.get('/api/notifications', async (req, res) => {
  try {
    const { phone, role = 'citizen' } = req.query;
    let query = supabase
      .from('notifications')
      .select('*')
      .order('id', { ascending: false })
      .limit(20);

    if (phone) {
      query = query.eq('user_phone', String(phone));
    } else if (role) {
      query = query.eq('role', String(role));
    }

    const { data, error } = await query;
    if (error) {
      return res.status(502).json({ success: false, error: error.message });
    }
    res.json({ success: true, notifications: data || [] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/notifications/:id/read', async (req, res) => {
  try {
    const { error } = await supabase
      .from('notifications')
      .update({ is_read: true })
      .eq('id', Number(req.params.id));
    if (error) {
      return res.status(502).json({ success: false, error: error.message });
    }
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

async function verifySupabaseStartup() {
  for (const table of ['complaints', 'citizens', 'departments', 'users', 'activity_logs', 'notifications']) {
    const { error } = await supabase.from(table).select('id').limit(1);
    if (error) {
      console.warn(`[Eco-Saathi] Supabase table "${table}" not ready (${error.message}). Run supabase/schema.sql in Supabase Dashboard -> SQL Editor.`);
      return false;
    }
  }
  const { error: colErr } = await supabase
    .from('complaints')
    .select('lat, lng, image_urls, cluster_id, resolution_image_url')
    .limit(1);
  if (colErr) {
    console.warn(`[Eco-Saathi] Supabase complaints columns not ready (${colErr.message}). Run supabase/schema.sql in Supabase Dashboard -> SQL Editor.`);
    return false;
  }
  return true;
}

// Start Server & cluster existing duplicate reports on startup
app.listen(PORT, () => {
  console.log(`[Eco-Saathi Server] Running on http://localhost:${PORT} (Supabase-only storage)`);
  verifySupabaseStartup()
    .then((ready) => {
      if (ready) {
        return syncIssueClusters();
      }
      return null;
    })
    .catch((err) => console.warn('Initial Supabase startup warning:', err.message));
});
