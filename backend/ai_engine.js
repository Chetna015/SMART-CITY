/**
 * Eco-Saathi Multimodal AI Processing & Automated Routing Engine
 *
 * Tier 1 (Online / Local LLM):
 *   1. Google Gemini Multimodal API (Image Vision + Audio Speech + Text NLP)
 *   2. OpenAI API (Whisper-1 Audio Transcription + GPT-4o-mini Vision)
 *   3. Local Ollama Vision Model (Offline-capable Vision LLM)
 *
 * Tier 2 (Offline / Unconfigured Fallback):
 *   Deterministic keyword & hazard-rule heuristic engine.
 */

const AI_TIMEOUT_MS = 18000;

export const CATEGORY_RULES = [
  {
    category: 'garbage',
    name: 'Health & Sanitation Department',
    department_id: 1,
    sla_hours: 24,
    keywords: ['garbage', 'trash', 'waste', 'dump', 'overflowing', 'debris', 'litter', 'rubbish', 'dustbin', 'bin', 'plastic', 'foul smell', 'kachra'],
    defaultPriority: 'Medium',
    urgencyKeywords: ['market', 'hospital', 'school', 'overflowing', 'toxic', 'disease', 'infestation', 'animals']
  },
  {
    category: 'pothole',
    name: 'Public Works Department (PWD)',
    department_id: 2,
    sla_hours: 48,
    keywords: ['pothole', 'road', 'asphalt', 'crater', 'crack', 'pavement', 'damaged road', 'speedbreaker', 'footpath', 'sidewalk', 'gaddha', 'sadak'],
    defaultPriority: 'High',
    urgencyKeywords: ['deep', 'accident', 'injury', 'two-wheeler', 'main road', 'highway', 'dangerous', 'broken axle']
  },
  {
    category: 'streetlight',
    name: 'Electricity & Lighting Board',
    department_id: 3,
    sla_hours: 18,
    keywords: ['streetlight', 'street light', 'light', 'lamp', 'dark', 'bulb', 'wire', 'pole', 'electricity', 'blackout', 'batti'],
    defaultPriority: 'Medium',
    urgencyKeywords: ['sparking', 'live wire', 'hanging wire', 'danger', 'crime', 'girls hostel', 'junction']
  },
  {
    category: 'water_leak',
    name: 'Jal Sansthan (Water Works)',
    department_id: 4,
    sla_hours: 12,
    keywords: ['water', 'pipe', 'pipeline', 'leak', 'burst', 'drinking water', 'tap', 'flooding', 'jal', 'pani', 'valve'],
    defaultPriority: 'High',
    urgencyKeywords: ['burst', 'flooding homes', 'drinking water loss', 'submerged', 'contamination', 'high pressure']
  },
  {
    category: 'sewage',
    name: 'Sewage & Drainage Department',
    department_id: 5,
    sla_hours: 24,
    keywords: ['sewage', 'drain', 'gutter', 'manhole', 'drainage', 'clogged', 'nalla', 'dirty water', 'sewer', 'overflowing gutter'],
    defaultPriority: 'High',
    urgencyKeywords: ['open manhole', 'child', 'stagnant', 'dengue', 'overflowing into house', 'hazardous']
  },
  {
    category: 'traffic_signal',
    name: 'Traffic & Transport Authority',
    department_id: 6,
    sla_hours: 6,
    keywords: ['traffic', 'signal', 'junction', 'congestion', 'jam', 'red light', 'sensor', 'zebra crossing'],
    defaultPriority: 'High',
    urgencyKeywords: ['blinking', 'collision', 'deadlock', 'busy intersection', 'school hours']
  },
  {
    category: 'tree',
    name: 'Horticulture & Urban Forestry',
    department_id: 7,
    sla_hours: 36,
    keywords: ['tree', 'branch', 'fallen tree', 'greenery', 'park', 'leaves', 'bush', 'garden', 'electric line tree'],
    defaultPriority: 'Medium',
    urgencyKeywords: ['fallen on road', 'blocking traffic', 'fell on car', 'touching electric line', 'storm']
  }
];

const HIGH_PRIORITY_TERMS = [
  'danger', 'accident', 'emergency', 'urgent', 'sparking', 'live wire', 'open manhole',
  'burst', 'hospital', 'school', 'flood', 'injury', 'hazard', 'severe', 'immediately'
];

const LOW_PRIORITY_TERMS = [
  'minor', 'small', 'cosmetic', 'paint', 'cleaning', 'faded', 'slight', 'suggestion'
];

const VALID_PRIORITIES = ['Low', 'Medium', 'High'];
const OUT_OF_SCOPE_CATEGORIES = new Set([
  'out_of_scope', 'invalid', 'none', 'irrelevant', 'not_applicable', 'not_civic', 'other', 'unknown'
]);
const DEFAULT_REJECTION_MESSAGE =
  'This does not fall under any municipal department. Please check the image you uploaded and submit a valid civic issue photo.';

function findExactRuleByCategory(category) {
  const normalized = String(category || '').trim().toLowerCase();
  return CATEGORY_RULES.find(r => r.category === normalized) || null;
}

function normalizePriority(priority, fallbackPriority = 'Medium') {
  const match = VALID_PRIORITIES.find(
    p => p.toLowerCase() === String(priority || '').trim().toLowerCase()
  );
  return match || fallbackPriority;
}

function computeSlaHours(rule, priority) {
  const base = rule.sla_hours || 24;
  if (priority === 'High') return Math.min(12, base);
  if (priority === 'Low') return Math.max(48, base);
  return base;
}

function buildRouting(rule, priority, confidence, sourceLabel) {
  return {
    department_id: rule.department_id,
    department_name: rule.name,
    category: rule.category,
    sla_hours: computeSlaHours(rule, priority),
    routing_rule: `Auto-routed to ${rule.name} via ${sourceLabel} ("${rule.category}", ${Math.round(confidence * 100)}% confidence).`
  };
}

function buildCivicPrompt({ description, audioTranscript, landmark, area, imageCount = 0, hasAudio = false }) {
  const categories = CATEGORY_RULES.map(r => `${r.category} (${r.name})`).join(', ');
  const imageInstruction =
    imageCount > 1
      ? `${imageCount} uploaded photos of the civic issue are attached. Inspect ALL attached images carefully.`
      : imageCount === 1
        ? 'An uploaded photo of the civic issue is attached. Inspect the actual image pixels carefully.'
        : 'No photo attached.';

  return [
    'You are the Eco-Saathi Smart Municipal Civic Issue Triage AI.',
    `Supported municipal categories and departments: ${categories}.`,
    `Citizen description: "${description || 'Not provided'}"`,
    `Voice transcript (if provided): "${audioTranscript || 'Not provided'}"`,
    `Area: "${area || 'Unknown'}", Landmark: "${landmark || 'Unknown'}"`,
    imageInstruction,
    hasAudio ? 'An uploaded voice recording from the citizen is attached. Transcribe/understand its spoken content (may be English, Hindi, or Bhojpuri) and factor it into the classification and urgency.' : '',
    'STRICT VALIDATION RULE:',
    '- First verify whether this submission depicts a genuine public/municipal civic issue falling under one of the 7 supported categories above.',
    '- If any uploaded photo shows a selfie, person portrait, pet/animal, indoor room/desk, food, document, screenshot, meme, random personal item, blank/unrecognizable image, or anything unrelated to municipal civic infrastructure/environment (even if the text mentions a civic issue), you MUST reject it as out of scope.',
    '- If no photo is attached and the text/audio does not describe any municipal civic issue, also reject it as out of scope.',
    '- When out of scope, set "is_valid_civic_issue": false, "category": "out_of_scope", and write a clear "rejection_reason" telling the citizen what is in the image/input and that it does not fall under any municipal department.',
    'Return ONLY valid JSON with these exact keys:',
    '{',
    '  "is_valid_civic_issue": <true or false>,',
    '  "category": "<one of: garbage | pothole | streetlight | water_leak | sewage | traffic_signal | tree | out_of_scope>",',
    '  "priority": "<one of: Low | Medium | High>",',
    '  "confidence": <number between 0.0 and 1.0>,',
    '  "tags": ["<short tag 1>", "<short tag 2>"],',
    '  "visual_findings": "<concise 1-sentence description of what is visible across the photo(s), or empty string if no photo>",',
    '  "audio_transcript": "<verbatim/translated transcript of the voice recording if audio was attached, else empty string>",',
    '  "rejection_reason": "<if is_valid_civic_issue is false, concise message explaining why it does not fall under any municipal department; otherwise empty string>",',
    '  "reasoning": "<concise 1-2 sentence explanation combining visual, audio, and text evidence>"',
    '}'
  ].filter(Boolean).join('\n');
}

function parseAIJson(rawText) {
  if (!rawText) throw new Error('Empty AI response');
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  return JSON.parse(cleaned);
}

/**
 * Reports which real AI backends are currently configured in environment variables.
 */
export function getAIProviderStatus() {
  const geminiConfigured = Boolean(process.env.GEMINI_API_KEY?.trim());
  const openaiConfigured = Boolean(process.env.OPENAI_API_KEY?.trim());
  const ollamaConfigured = Boolean(process.env.OLLAMA_VISION_MODEL?.trim());

  const activeProviders = [];
  if (geminiConfigured) activeProviders.push(`Gemini (${process.env.GEMINI_MODEL || 'gemini-2.5-flash'})`);
  if (openaiConfigured) activeProviders.push(`OpenAI (${process.env.OPENAI_VISION_MODEL || 'gpt-4o-mini'} + Whisper)`);
  if (ollamaConfigured) activeProviders.push(`Ollama (${process.env.OLLAMA_VISION_MODEL})`);

  return {
    multimodalEnabled: activeProviders.length > 0,
    activeProviders,
    fallbackEngine: 'Deterministic Keyword Rules (Offline)'
  };
}

/**
 * Google Gemini Multimodal REST API (supports multiple Images + Audio + Text in one call).
 */
async function analyzeWithGemini({ images = [], audioBuffer, audioMimeType, description, audioTranscript, landmark, area }) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;

  const model = process.env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const parts = [
    {
      text: buildCivicPrompt({
        description,
        audioTranscript,
        landmark,
        area,
        imageCount: images.length,
        hasAudio: Boolean(audioBuffer)
      })
    }
  ];

  for (const img of images) {
    if (!img?.buffer) continue;
    parts.push({
      inline_data: {
        mime_type: img.mimeType || 'image/jpeg',
        data: img.buffer.toString('base64')
      }
    });
  }

  if (audioBuffer) {
    parts.push({
      inline_data: {
        mime_type: audioMimeType || 'audio/webm',
        data: audioBuffer.toString('base64')
      }
    });
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.2
      }
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini API ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  const parsed = parseAIJson(rawText);

  return {
    provider: `gemini:${model}`,
    mode: images.length > 0 ? 'ai-multimodal' : 'ai-nlp',
    parsed
  };
}

/**
 * OpenAI Whisper-1 Audio Transcription + GPT-4o-mini Vision REST API.
 */
async function analyzeWithOpenAI({ images = [], audioBuffer, audioMimeType, audioFilename, description, audioTranscript, landmark, area }) {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) return null;

  let whisperTranscript = '';

  // Step 1: Real Whisper transcription if an audio file buffer was uploaded
  if (audioBuffer) {
    const form = new FormData();
    const mime = audioMimeType || 'audio/webm';
    const filename = audioFilename || 'voice.webm';
    form.append('file', new Blob([audioBuffer], { type: mime }), filename);
    form.append('model', 'whisper-1');

    const whisperRes = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
      body: form
    });

    if (whisperRes.ok) {
      const whisperJson = await whisperRes.json();
      whisperTranscript = (whisperJson?.text || '').trim();
    } else {
      const errText = await whisperRes.text().catch(() => '');
      throw new Error(`Whisper API ${whisperRes.status}: ${errText.slice(0, 200)}`);
    }
  }

  const mergedTranscript = [audioTranscript, whisperTranscript].filter(Boolean).join(' ').trim();
  const model = process.env.OPENAI_VISION_MODEL?.trim() || 'gpt-4o-mini';

  const userContent = [
    {
      type: 'text',
      text: buildCivicPrompt({
        description,
        audioTranscript: mergedTranscript,
        landmark,
        area,
        imageCount: images.length,
        hasAudio: false
      })
    }
  ];

  for (const img of images) {
    if (!img?.buffer) continue;
    const mime = img.mimeType || 'image/jpeg';
    userContent.push({
      type: 'image_url',
      image_url: {
        url: `data:${mime};base64,${img.buffer.toString('base64')}`
      }
    });
  }

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    body: JSON.stringify({
      model,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: userContent }]
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`OpenAI API ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const rawText = data?.choices?.[0]?.message?.content;
  const parsed = parseAIJson(rawText);
  if (whisperTranscript && !parsed.audio_transcript) {
    parsed.audio_transcript = whisperTranscript;
  }

  return {
    provider: whisperTranscript ? `openai:${model}+whisper-1` : `openai:${model}`,
    mode: images.length > 0 ? 'ai-multimodal' : 'ai-nlp',
    parsed
  };
}

/**
 * Local Offline Ollama Vision LLM (e.g. llava, llama3.2-vision).
 */
async function analyzeWithOllama({ images = [], description, audioTranscript, landmark, area }) {
  const model = process.env.OLLAMA_VISION_MODEL?.trim();
  if (!model) return null;

  const baseUrl = (process.env.OLLAMA_BASE_URL?.trim() || 'http://127.0.0.1:11434').replace(/\/$/, '');
  const prompt = buildCivicPrompt({
    description,
    audioTranscript,
    landmark,
    area,
    imageCount: images.length,
    hasAudio: false
  });

  const payload = {
    model,
    prompt,
    format: 'json',
    stream: false
  };
  const encodedImages = images.filter(img => img?.buffer).map(img => img.buffer.toString('base64'));
  if (encodedImages.length > 0) {
    payload.images = encodedImages;
  }

  const res = await fetch(`${baseUrl}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    throw new Error(`Ollama API ${res.status}`);
  }

  const data = await res.json();
  const parsed = parseAIJson(data?.response);

  return {
    provider: `ollama:${model}`,
    mode: encodedImages.length > 0 ? 'ai-local-vision' : 'ai-local-llm',
    parsed
  };
}

/**
 * Deterministic Keyword & Hazard Heuristic Fallback (used ONLY when offline or unconfigured).
 */
function analyzeWithKeywordFallback({ imageFilename = '', description = '', audioTranscript = '', landmark = '', area = '', fallbackReason = '' }) {
  const combinedText = `${description} ${audioTranscript} ${landmark} ${area} ${imageFilename}`.toLowerCase();

  let bestMatch = null;
  let highestScore = 0;
  const detectedTags = [];

  for (const rule of CATEGORY_RULES) {
    let score = 0;
    for (const kw of rule.keywords) {
      if (combinedText.includes(kw)) {
        score += 2;
        if (!detectedTags.includes(kw)) detectedTags.push(kw);
      }
    }

    if (imageFilename.toLowerCase().includes(rule.category)) {
      score += 4;
    }

    if (score > highestScore) {
      highestScore = score;
      bestMatch = rule;
    }
  }

  const matchedAny = Boolean(bestMatch && highestScore > 0);
  if (!matchedAny) {
    const reasonNote = fallbackReason ? ` (${fallbackReason})` : '';
    const rejectionReason = 'This does not fall under any municipal department. Please check the image you uploaded and provide valid civic issue details.';
    return {
      isValidCivicIssue: false,
      category: 'out_of_scope',
      priority: 'Low',
      confidence: 0.25,
      tags: ['out_of_scope'],
      visualFindings: '',
      transcript: audioTranscript || '',
      mode: 'offline-fallback',
      provider: 'keyword-rules',
      fallbackReason: fallbackReason || 'Offline mode',
      rejectionReason,
      aiAnalysis: `Offline Keyword Heuristic Fallback${reasonNote}: ${rejectionReason}`,
      routing: null
    };
  }

  // Honest heuristic confidence: scaled up to 0.78 when multiple keywords match
  const confidence = Number(Math.min(0.78, 0.45 + highestScore * 0.04).toFixed(2));

  let priority = bestMatch.defaultPriority;
  let priorityReason = 'Standard response priority based on offline keyword rules.';

  let highCount = 0;
  for (const term of HIGH_PRIORITY_TERMS) {
    if (combinedText.includes(term)) {
      highCount++;
      if (!detectedTags.includes(term)) detectedTags.push(term);
    }
  }

  for (const term of bestMatch.urgencyKeywords) {
    if (combinedText.includes(term)) {
      highCount += 2;
    }
  }

  if (highCount >= 2 || combinedText.includes('accident') || combinedText.includes('open manhole') || combinedText.includes('live wire')) {
    priority = 'High';
    priorityReason = 'High severity hazard keywords detected.';
  } else if (LOW_PRIORITY_TERMS.some(t => combinedText.includes(t)) && highCount === 0) {
    priority = 'Low';
    priorityReason = 'Routine maintenance keywords detected with no hazard terms.';
  }

  const routing = buildRouting(bestMatch, priority, confidence, 'Offline Keyword Fallback');
  const reasonNote = fallbackReason ? ` (${fallbackReason})` : '';
  const aiAnalysis = `Offline Keyword Heuristic Fallback${reasonNote}: Classified as "${bestMatch.category}" (${Math.round(confidence * 100)}% heuristic match). Priority: "${priority}". ${priorityReason}`;

  return {
    isValidCivicIssue: true,
    category: bestMatch.category,
    priority,
    confidence,
    tags: detectedTags,
    visualFindings: '',
    transcript: audioTranscript || '',
    mode: 'offline-fallback',
    provider: 'keyword-rules',
    fallbackReason: fallbackReason || 'Offline mode',
    rejectionReason: '',
    aiAnalysis,
    routing
  };
}

/**
 * Main entry point: runs real Multimodal Vision/Audio AI when online & configured,
 * falling back to deterministic keyword rules when offline or unconfigured.
 */
export async function analyzeCivicReport({
  images = [],
  imageBuffer = null,
  imageMimeType = '',
  imageFilename = '',
  audioBuffer = null,
  audioMimeType = '',
  audioFilename = '',
  description = '',
  audioTranscript = '',
  landmark = '',
  area = ''
}) {
  const normalizedImages = Array.isArray(images) && images.length > 0
    ? images.filter(img => img && img.buffer)
    : (imageBuffer ? [{ buffer: imageBuffer, mimeType: imageMimeType, filename: imageFilename }] : []);

  const combinedImageFilename = [
    imageFilename,
    ...normalizedImages.map(img => img.filename).filter(Boolean)
  ].filter(Boolean).join(' ');

  const inputPayload = {
    images: normalizedImages,
    audioBuffer,
    audioMimeType,
    audioFilename,
    description,
    audioTranscript,
    landmark,
    area
  };

  const providers = [analyzeWithGemini, analyzeWithOpenAI, analyzeWithOllama];
  const providerErrors = [];

  for (const runProvider of providers) {
    try {
      const result = await runProvider(inputPayload);
      if (result && result.parsed) {
        const { parsed, provider, mode } = result;
        const normalizedCategory = String(parsed.category || '').trim().toLowerCase();
        const exactRule = findExactRuleByCategory(normalizedCategory);
        const rawConf = Number(parsed.confidence);
        const confidence = Number.isFinite(rawConf)
          ? Number(Math.min(0.99, Math.max(0.1, rawConf)).toFixed(2))
          : 0.85;
        const visualFindings = typeof parsed.visual_findings === 'string' ? parsed.visual_findings.trim() : '';
        const transcript = (typeof parsed.audio_transcript === 'string' && parsed.audio_transcript.trim())
          ? parsed.audio_transcript.trim()
          : (audioTranscript || '');

        const isOutOfScope =
          parsed.is_valid_civic_issue === false ||
          OUT_OF_SCOPE_CATEGORIES.has(normalizedCategory) ||
          !exactRule;

        if (isOutOfScope) {
          const parsedReason = typeof parsed.rejection_reason === 'string' ? parsed.rejection_reason.trim() : '';
          const parsedReasoning = typeof parsed.reasoning === 'string' ? parsed.reasoning.trim() : '';
          const rejectionReason = parsedReason || parsedReasoning || DEFAULT_REJECTION_MESSAGE;
          const tags = Array.isArray(parsed.tags) && parsed.tags.length > 0
            ? parsed.tags.map(String).slice(0, 8)
            : ['out_of_scope'];
          const aiAnalysis = `[${provider}] Not a Civic Issue: ${visualFindings ? `Visual: ${visualFindings} ` : ''}${rejectionReason}`;

          return {
            isValidCivicIssue: false,
            category: 'out_of_scope',
            priority: 'Low',
            confidence,
            tags,
            visualFindings,
            transcript,
            mode,
            provider,
            rejectionReason,
            aiAnalysis,
            routing: null
          };
        }

        const rule = exactRule;
        const priority = normalizePriority(parsed.priority, rule.defaultPriority);
        const tags = Array.isArray(parsed.tags) && parsed.tags.length > 0
          ? parsed.tags.map(String).slice(0, 8)
          : [rule.category];
        const reasoning = typeof parsed.reasoning === 'string' && parsed.reasoning.trim()
          ? parsed.reasoning.trim()
          : `Classified as "${rule.category}" with ${priority} priority.`;

        const routing = buildRouting(rule, priority, confidence, provider);
        const aiAnalysis = `[${provider}] ${visualFindings ? `Visual: ${visualFindings} ` : ''}${reasoning}`;

        return {
          isValidCivicIssue: true,
          category: rule.category,
          priority,
          confidence,
          tags,
          visualFindings,
          transcript,
          mode,
          provider,
          rejectionReason: '',
          aiAnalysis,
          routing
        };
      }
    } catch (err) {
      console.warn('[AI Engine] Provider failed, trying next/fallback:', err.message);
      providerErrors.push(err.message);
    }
  }

  const fallbackReason = providerErrors.length > 0
    ? `AI provider unreachable (${providerErrors[0]})`
    : 'No multimodal API key or local Ollama model configured';

  return analyzeWithKeywordFallback({
    imageFilename: combinedImageFilename,
    description,
    audioTranscript,
    landmark,
    area,
    fallbackReason
  });
}

function isScreenshotFilename(filename = '') {
  return /screenshot|screen[\s_-]?shot|screen[\s_-]?cap|snipping/i.test(String(filename || ''));
}

function buildResolutionVerificationPrompt({ category, title, description, area, landmark, resolutionRemarks, beforeCount = 0 }) {
  const imageMapping = beforeCount > 0
    ? `${beforeCount} BEFORE photo(s) from the citizen complaint are attached first (Images 1..${beforeCount}), followed by the LAST image which is the admin's AFTER resolution proof photo.`
    : 'One image is attached: the admin resolution proof photo (AFTER).';

  return [
    'You are the Eco-Saathi Municipal Resolution Verification Auditor.',
    `Complaint Category: "${category || 'civic'}"`,
    `Complaint Title: "${title || 'Civic Issue'}"`,
    `Complaint Description: "${description || 'Not provided'}"`,
    `Complaint Area/Landmark: "${area || 'Unknown'}", "${landmark || 'Unknown'}"`,
    `Admin Resolution Remarks: "${resolutionRemarks || 'Not provided'}"`,
    imageMapping,
    'STRICT ZERO-TOLERANCE AUDIT RULES:',
    '- Reject ("approved": false) ANY anonymous, fake, or unrelated photo: screenshots, video calls, UI captures, selfies, person portraits, indoor rooms/desks/walls, pets, documents, memes, stock images, blank/black/blurry frames, or anything not showing outdoor public/municipal infrastructure.',
    '- Reject ("approved": false) if the AFTER photo does not match the SAME ISSUE TYPE (category) as the complaint.',
    beforeCount > 0
      ? '- Reject ("approved": false) if the AFTER photo appears to be from a completely different place/street/setting than the BEFORE photo(s) (compare road surface, nearby walls, buildings, poles, trees, or drain structures).'
      : '',
    '- Reject ("approved": false) if the AFTER photo still shows the unresolved civic hazard (overflowing garbage still present, deep unfilled pothole, broken dark streetlight, leaking pipe, clogged drain, fallen tree).',
    '- Approve ("approved": true) ONLY when the AFTER photo clearly shows the same civic site/issue cleaned, repaired, or resolved.',
    'Return ONLY valid JSON with these exact keys:',
    '{',
    '  "approved": <true or false>,',
    '  "same_location_match": <true or false>,',
    '  "same_issue_match": <true or false>,',
    '  "confidence": <number between 0.0 and 1.0>,',
    '  "visual_findings": "<concise 1-sentence description of what is visible in the AFTER resolution photo>",',
    '  "reason": "<concise explanation for approval or rejection>"',
    '}'
  ].filter(Boolean).join('\n');
}

export async function verifyResolutionEvidence({
  resolutionImage,
  originalImages = [],
  originalImage = null,
  category = '',
  title = '',
  description = '',
  area = '',
  landmark = '',
  resolutionRemarks = ''
}) {
  if (!resolutionImage?.buffer) {
    return {
      approved: false,
      confidence: 0,
      provider: 'validation',
      visualFindings: '',
      reason: 'Resolution proof photo is required.'
    };
  }

  if (isScreenshotFilename(resolutionImage.filename)) {
    return {
      approved: false,
      confidence: 0.99,
      provider: 'filename-guard',
      visualFindings: 'Uploaded file appears to be a screenshot.',
      reason: 'Screenshots or anonymous gallery captures are not accepted. Please capture or upload a real geo-tagged on-site photo of the resolved complaint.'
    };
  }

  const normalizedBefore = Array.isArray(originalImages) && originalImages.length > 0
    ? originalImages.filter((img) => img && img.buffer)
    : (originalImage?.buffer ? [originalImage] : []);

  const prompt = buildResolutionVerificationPrompt({
    category,
    title,
    description,
    area,
    landmark,
    resolutionRemarks,
    beforeCount: normalizedBefore.length
  });

  const orderedImages = [...normalizedBefore, resolutionImage];

  // Try Gemini first (with brief retry on transient 503/429)
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  if (geminiKey) {
    const model = process.env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`;
    const parts = [{ text: prompt }];
    for (const img of orderedImages) {
      parts.push({
        inline_data: {
          mime_type: img.mimeType || 'image/jpeg',
          data: img.buffer.toString('base64')
        }
      });
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(AI_TIMEOUT_MS),
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: { responseMimeType: 'application/json', temperature: 0.1 }
          })
        });
        if (res.ok) {
          const data = await res.json();
          const parsed = parseAIJson(data?.candidates?.[0]?.content?.parts?.[0]?.text);
          const approved =
            parsed?.approved === true &&
            parsed?.same_issue_match !== false &&
            (normalizedBefore.length === 0 || parsed?.same_location_match !== false);
          const visualFindings = typeof parsed?.visual_findings === 'string' ? parsed.visual_findings.trim() : '';
          const reason = typeof parsed?.reason === 'string' && parsed.reason.trim()
            ? parsed.reason.trim()
            : (approved ? 'Resolution photo verified.' : 'Uploaded photo does not match the complaint site or resolved issue.');
          return {
            approved,
            confidence: Number(parsed?.confidence) || 0.85,
            provider: `gemini:${model}`,
            visualFindings,
            reason
          };
        }
        if ((res.status === 503 || res.status === 429) && attempt < 2) {
          await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
          continue;
        }
        const errText = await res.text().catch(() => '');
        console.warn(`[AI Resolution Audit] Gemini HTTP ${res.status}: ${errText.slice(0, 150)}`);
        break;
      } catch (err) {
        console.warn('[AI Resolution Audit] Gemini attempt error:', err.message);
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
          continue;
        }
      }
    }
  }

  // Try OpenAI Vision next
  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  if (openaiKey) {
    try {
      const model = process.env.OPENAI_VISION_MODEL?.trim() || 'gpt-4o-mini';
      const userContent = [{ type: 'text', text: prompt }];
      for (const img of orderedImages) {
        userContent.push({
          type: 'image_url',
          image_url: { url: `data:${img.mimeType || 'image/jpeg'};base64,${img.buffer.toString('base64')}` }
        });
      }
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${openaiKey}` },
        signal: AbortSignal.timeout(AI_TIMEOUT_MS),
        body: JSON.stringify({
          model,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: userContent }]
        })
      });
      if (res.ok) {
        const data = await res.json();
        const parsed = parseAIJson(data?.choices?.[0]?.message?.content);
        const approved =
          parsed?.approved === true &&
          parsed?.same_issue_match !== false &&
          (normalizedBefore.length === 0 || parsed?.same_location_match !== false);
        const visualFindings = typeof parsed?.visual_findings === 'string' ? parsed.visual_findings.trim() : '';
        const reason = typeof parsed?.reason === 'string' && parsed.reason.trim()
          ? parsed.reason.trim()
          : (approved ? 'Resolution photo verified.' : 'Uploaded photo does not match the complaint site or resolved issue.');
        return {
          approved,
          confidence: Number(parsed?.confidence) || 0.85,
          provider: `openai:${model}`,
          visualFindings,
          reason
        };
      }
    } catch (err) {
      console.warn('[AI Resolution Audit] OpenAI failed:', err.message);
    }
  }

  // Fail CLOSED: never accept an unverified / anonymous photo when AI Vision is unavailable
  return {
    approved: false,
    confidence: 0,
    provider: 'verification-unavailable',
    visualFindings: '',
    reason: 'AI Vision evidence verification is temporarily busy or unavailable. Please retry in a few seconds — unverified/anonymous photos cannot be accepted.'
  };
}
