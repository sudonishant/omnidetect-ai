import express from 'express';
import cors from 'cors';
import multer from 'multer';
import crypto from 'crypto';
import dotenv from 'dotenv';
import http from 'http';
import { Server as SocketIO } from 'socket.io';
import { v4 as uuidv4 } from 'uuid';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { extractDocumentFromBuffer, extractTextFromBuffer } from './services/documentParser.js';
import { analyzeTextLocally, analyzeWithGptZero } from './services/textDetector.js';
import { analyzeImage } from './services/imageDetector.js';
import { analyzeAudio } from './services/audioDetector.js';
import { saveKey, getKey, getKeyStatus } from './services/keyManager.js';
import { auditImageWithAI, auditTextWithAI, auditAudioWithAI, humanizeTextWithAI } from './services/openRouterService.js';
import { processTextIntoBlocks } from './services/textPipeline.js';
import { classifyBlocks, calculateSimilarityIndex } from './services/aiInferenceEngine.js';
import { createHighlightedPdf } from './services/pdfAnnotator.js';
import { generateReport } from './services/reportGenerator.js';
import { initDatabase, closeDatabase, findScanByHash, saveScanResult, getScanById, updateScanPaths } from './services/database.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '.env') });

const PORT = Number(process.env.PORT) || 5000;
const HOST = process.env.HOST || '0.0.0.0';
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024; // 30 MB
const MAX_OUTPUT_FILES = Number(process.env.MAX_OUTPUT_FILES) || 200;
const OUTPUT_TTL_MS = Number(process.env.OUTPUT_TTL_MS) || 24 * 60 * 60 * 1000; // 24h
const SCAN_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;
const SCAN_TOKEN_SECRET = process.env.SCAN_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
const SCAN_TOKEN_TTL_MS = Number(process.env.SCAN_TOKEN_TTL_MS) || 60 * 60 * 1000; // 1h

function signScanAccessToken(scanId) {
  const expiresAt = Date.now() + SCAN_TOKEN_TTL_MS;
  const payload = `${scanId}.${expiresAt}`;
  const mac = crypto
    .createHmac('sha256', SCAN_TOKEN_SECRET)
    .update(payload)
    .digest('base64url');
  return {
    accessToken: `${expiresAt}.${mac}`,
    accessTokenExpiresAt: new Date(expiresAt).toISOString()
  };
}

function verifyScanAccessToken(scanId, token) {
  if (typeof token !== 'string' || !token.includes('.')) return false;
  const dotIdx = token.indexOf('.');
  const expiresRaw = token.slice(0, dotIdx);
  const providedMac = token.slice(dotIdx + 1);
  if (!/^\d+$/.test(expiresRaw) || !providedMac) return false;
  const expiresAt = Number(expiresRaw);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) return false;

  const expectedMac = crypto
    .createHmac('sha256', SCAN_TOKEN_SECRET)
    .update(`${scanId}.${expiresAt}`)
    .digest('base64url');
  const bufA = Buffer.from(providedMac, 'utf8');
  const bufB = Buffer.from(expectedMac, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractScanAccessToken(req) {
  const headerToken = req.headers['x-scan-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (req.query && typeof req.query.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim();
  }
  return '';
}

function requireScanAccess(req, res, scanId) {
  const token = extractScanAccessToken(req);
  if (!verifyScanAccessToken(scanId, token)) {
    res.status(403).json({
      error: 'Forbidden: A valid, unexpired scan access token is required.'
    });
    return false;
  }
  return true;
}

const SUSPECT_METADATA_PATTERNS = [
  { label: 'stable diffusion', regex: /\bstable[\s_-]?diffusion\b/i },
  { label: 'midjourney', regex: /\bmidjourney\b/i },
  { label: 'dall-e', regex: /\bdall[\s_-]?e\b/i },
  { label: 'comfyui', regex: /\bcomfyui\b/i },
  { label: 'automatic1111', regex: /\bautomatic1111\b/i },
  { label: 'openai', regex: /\bopenai\b/i },
  { label: 'chatgpt', regex: /\bchatgpt\b/i },
  { label: 'suno', regex: /\bsuno(?:\.ai)?\b/i },
  { label: 'udio', regex: /\budio(?:\.ai|\.com)?\b/i },
  { label: 'elevenlabs', regex: /\beleven[\s_-]?labs\b/i },
  { label: 'novelai', regex: /\bnovelai\b/i },
  { label: 'steps:', regex: /\bsteps:\s*\d+/i },
  { label: 'cfg scale:', regex: /\bcfg\s+scale:/i },
  { label: 'negative prompt:', regex: /\bnegative\s+prompt:/i }
];

function getOutputDir() {
  const dir = process.env.OMNIDETECT_OUTPUT_DIR
    ? path.resolve(process.env.OMNIDETECT_OUTPUT_DIR)
    : path.join(__dirname, 'data', 'outputs');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getAllowedOrigins() {
  const raw = process.env.ALLOWED_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173';
  return raw.split(',').map(o => o.trim()).filter(Boolean);
}

function isOriginAllowed(origin) {
  if (!origin) return true; // Same-origin requests, curl, server-to-server health checks
  const allowed = getAllowedOrigins();
  if (allowed.includes('*')) return true;
  return allowed.includes(origin);
}

function corsOriginValidator(origin, callback) {
  if (isOriginAllowed(origin)) {
    return callback(null, true);
  }
  const err = new Error(`Origin "${origin}" is not permitted by CORS policy.`);
  err.statusCode = 403;
  return callback(err);
}

function timingSafeTokenMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) {
    return false;
  }
  const hashA = crypto.createHash('sha256').update(provided).digest();
  const hashB = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Protects administrative endpoints using ADMIN_API_TOKEN (fails closed when unset).
 */
function requireAdminToken(req, res, next) {
  const expected = process.env.ADMIN_API_TOKEN;
  if (!expected) {
    return res.status(503).json({
      error: 'Runtime key management is disabled. Set OPENROUTER_API_KEY in server environment variables, or configure ADMIN_API_TOKEN to enable this endpoint.'
    });
  }

  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const headerToken = typeof req.headers['x-admin-token'] === 'string'
    ? req.headers['x-admin-token'].trim()
    : '';
  const provided = bearerToken || headerToken;

  if (!timingSafeTokenMatch(provided, expected)) {
    return res.status(401).json({ error: 'Unauthorized: valid admin token required.' });
  }
  return next();
}

/**
 * Lightweight zero-dependency fixed-window in-memory rate limiter.
 */
export function createRateLimiter({ windowMs = 60_000, max = 60, message = 'Too many requests, please retry shortly.' } = {}) {
  const buckets = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets.entries()) {
      if (bucket.resetAt <= now) buckets.delete(key);
    }
  }, Math.max(windowMs, 30_000));
  cleanup.unref?.();

  return (req, res, next) => {
    if (process.env.DISABLE_RATE_LIMIT === 'true') return next();
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    let bucket = buckets.get(clientIp);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(clientIp, bucket);
    }
    bucket.count += 1;
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - bucket.count)));
    if (bucket.count > max) {
      return res.status(429).json({ error: message });
    }
    return next();
  };
}

/**
 * Best-effort pruning of generated PDF reports past TTL or file count cap.
 */
async function pruneOldOutputs() {
  try {
    const outputDir = getOutputDir();
    const entries = await fsp.readdir(outputDir, { withFileTypes: true });
    const files = [];
    const now = Date.now();

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.pdf')) continue;
      const fullPath = path.join(outputDir, entry.name);
      const stat = await fsp.stat(fullPath);
      if (now - stat.mtimeMs > OUTPUT_TTL_MS) {
        await fsp.unlink(fullPath).catch(() => {});
      } else {
        files.push({ fullPath, mtimeMs: stat.mtimeMs });
      }
    }

    if (files.length > MAX_OUTPUT_FILES) {
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const toRemove = files.slice(0, files.length - MAX_OUTPUT_FILES);
      await Promise.all(toRemove.map(f => fsp.unlink(f.fullPath).catch(() => {})));
    }
  } catch (err) {
    console.warn('[Outputs] Cleanup warning:', err.message);
  }
}

function buildScanCacheKey({ rawText, proMode, fastCheck, excludeQuotes, excludeReferences, excludeShort }) {
  const payload = JSON.stringify({
    v: 2,
    rawText,
    proMode: Boolean(proMode),
    fastCheck: Boolean(fastCheck),
    excludeQuotes: Boolean(excludeQuotes),
    excludeReferences: Boolean(excludeReferences),
    excludeShort: Boolean(excludeShort)
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const server = http.createServer(app);
const io = new SocketIO(server, {
  cors: {
    origin: corsOriginValidator,
    methods: ['GET', 'POST']
  }
});

// Baseline HTTP security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-XSS-Protection', '0');
  next();
});

app.use(cors({ origin: corsOriginValidator }));
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ limit: '5mb', extended: true }));

const generalLimiter = createRateLimiter({
  windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000,
  max: Number(process.env.RATE_LIMIT_MAX) || 120
});

const heavyLimiter = createRateLimiter({
  windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000,
  max: Number(process.env.HEAVY_RATE_LIMIT_MAX) || 30,
  message: 'Scan rate limit exceeded. Please wait before submitting more requests.'
});

const adminLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 10,
  message: 'Too many key management requests.'
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1
  }
});

/**
 * Health check endpoint (unthrottled for orchestrators & load balancers).
 */
app.get('/api/health', (req, res) => {
  const status = getKeyStatus();
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    hasOpenRouterKey: status.hasKey,
    keySource: status.source
  });
});

app.use('/api', generalLimiter);

/**
 * Settings Keys Endpoints (OpenRouter API Key — admin token protected)
 */
app.post('/api/settings/key', adminLimiter, requireAdminToken, (req, res, next) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const hasKeyField =
      Object.prototype.hasOwnProperty.call(body, 'openRouterKey') ||
      Object.prototype.hasOwnProperty.call(body, 'apiKeys') ||
      Object.prototype.hasOwnProperty.call(body, 'apiKey');

    if (!hasKeyField) {
      return res.status(400).json({
        error: 'Request body must include "openRouterKey" (pass null or "" to clear stored keys).'
      });
    }

    const keyInput = Object.prototype.hasOwnProperty.call(body, 'openRouterKey')
      ? body.openRouterKey
      : Object.prototype.hasOwnProperty.call(body, 'apiKeys')
        ? body.apiKeys
        : body.apiKey;

    const outcome = saveKey(keyInput);
    res.json({
      success: true,
      cleared: outcome.cleared,
      savedCount: outcome.savedCount,
      ignoredCount: outcome.ignoredCount,
      envOverridesStore: outcome.envOverridesStore,
      message: outcome.cleared
        ? 'Stored OpenRouter keys cleared.'
        : outcome.envOverridesStore
          ? `Saved ${outcome.savedCount} key(s) encrypted on disk, note OPENROUTER_API_KEY env var currently takes precedence.`
          : `Saved ${outcome.savedCount} OpenRouter key(s) encrypted with AES-256-GCM.`
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/settings/key/status', (req, res) => {
  res.json(getKeyStatus());
});

/**
 * Text and Document Detection Endpoint
 */
app.post('/api/detect/text', heavyLimiter, upload.single('file'), async (req, res, next) => {
  try {
    let textToAnalyze = '';
    let fileName = 'Direct Input';
    let fileType = 'text/plain';

    if (req.file) {
      fileName = req.file.originalname;
      fileType = req.file.mimetype;
      textToAnalyze = await extractTextFromBuffer(req.file.buffer, req.file.mimetype, req.file.originalname);
    } else if (typeof req.body?.text === 'string' && req.body.text.length > 0) {
      textToAnalyze = req.body.text;
    } else {
      return res.status(400).json({ error: 'No text or file provided' });
    }

    if (!textToAnalyze || textToAnalyze.trim().length === 0) {
      return res.status(400).json({ error: 'Extracted text content is empty' });
    }

    const gptZeroKey = req.headers['x-gptzero-key'] || req.body?.gptZeroKey;

    const localResult = analyzeTextLocally(textToAnalyze);
    let finalResult = {
      ...localResult,
      fileName,
      fileType,
      engine: 'Local Heuristics Engine'
    };

    if (typeof gptZeroKey === 'string' && gptZeroKey.trim().length > 0) {
      try {
        const gptZeroResult = await analyzeWithGptZero(textToAnalyze, gptZeroKey.trim());
        finalResult = {
          ...finalResult,
          gptZero: gptZeroResult,
          aiProbability: gptZeroResult.aiProbability,
          verdict: gptZeroResult.verdict,
          engine: 'GPTZero Hybrid Engine'
        };
      } catch (gptErr) {
        console.warn('[TextDetect] GPTZero scan failed, falling back to local:', gptErr.message);
        finalResult.warning = `GPTZero API scan failed: ${gptErr.message}. Showing local heuristic metrics.`;
      }
    }

    const proMode = req.body?.proMode === 'true' || req.body?.proMode === true;
    if (getKey()) {
      try {
        finalResult.aiAuditExplanation = await auditTextWithAI(textToAnalyze, finalResult, proMode);
      } catch (orErr) {
        console.warn('[TextDetect] OpenRouter text audit failed:', orErr.message);
      }
    }

    return res.json(finalResult);
  } catch (error) {
    return next(error);
  }
});

/**
 * Image Detection Endpoint
 */
app.post('/api/detect/image', heavyLimiter, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No image file uploaded' });
    }

    const imageResult = await analyzeImage(req.file.buffer, req.file.originalname);
    imageResult.fileName = req.file.originalname;
    imageResult.fileSize = req.file.size;
    imageResult.fileType = req.file.mimetype;
    imageResult.hashSha256 = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
    imageResult.hashMd5 = crypto.createHash('md5').update(req.file.buffer).digest('hex');

    const proMode = req.body?.proMode === 'true' || req.body?.proMode === true;
    const fastCheck = req.body?.fastCheck === 'true' || req.body?.fastCheck === true;

    if (!fastCheck && getKey()) {
      try {
        imageResult.aiAuditExplanation = await auditImageWithAI(imageResult, proMode);
      } catch (orErr) {
        console.warn('[ImageDetect] OpenRouter image audit failed:', orErr.message);
      }
    }

    return res.json(imageResult);
  } catch (error) {
    return next(error);
  }
});

/**
 * Audio Detection Endpoint
 */
app.post('/api/detect/audio', heavyLimiter, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No audio file uploaded' });
    }

    const audioResult = await analyzeAudio(req.file.buffer, req.file.mimetype);
    audioResult.fileName = req.file.originalname;
    audioResult.fileSize = req.file.size;
    audioResult.fileType = req.file.mimetype;
    audioResult.hashSha256 = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
    audioResult.hashMd5 = crypto.createHash('md5').update(req.file.buffer).digest('hex');

    const proMode = req.body?.proMode === 'true' || req.body?.proMode === true;
    const fastCheck = req.body?.fastCheck === 'true' || req.body?.fastCheck === true;

    if (!fastCheck && getKey()) {
      try {
        audioResult.aiAuditExplanation = await auditAudioWithAI(audioResult, proMode);
      } catch (orErr) {
        console.warn('[AudioDetect] OpenRouter audio audit failed:', orErr.message);
      }
    }

    return res.json(audioResult);
  } catch (error) {
    return next(error);
  }
});

/**
 * Generic Forensic Metadata Deep Scanner Endpoint
 */
app.post('/api/detect/metadata', heavyLimiter, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const { buffer, originalname: name, mimetype: type = '', size } = req.file;
    const hashSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const hashMd5 = crypto.createHash('md5').update(buffer).digest('hex');

    let extractedProps = {};
    let searchableText = '';

    if (type.startsWith('image/')) {
      try {
        const imageInfo = await analyzeImage(buffer, name);
        extractedProps = imageInfo.rawMetadata || {};
        searchableText = JSON.stringify(extractedProps);
      } catch (err) {
        extractedProps = { error: `Could not parse image tags: ${err.message}` };
      }
    } else if (type.startsWith('audio/')) {
      try {
        const audioInfo = await analyzeAudio(buffer, type);
        extractedProps = audioInfo.metadataAnalysis?.rawMetadata || {};
        searchableText = JSON.stringify(extractedProps);
      } catch (err) {
        extractedProps = { error: `Could not parse audio metadata: ${err.message}` };
      }
    } else {
      const sampleLen = Math.min(buffer.length, 100_000);
      const sampleText = buffer
        .subarray(0, sampleLen)
        .toString('latin1')
        .replace(/[^\x20-\x7E]+/g, ' ')
        .trim();
      searchableText = sampleText;
      extractedProps = {
        sampledBytes: sampleLen,
        totalBytes: size,
        asciiPreview: sampleText.slice(0, 500)
      };
    }

    const suspectMatches = SUSPECT_METADATA_PATTERNS
      .filter(p => p.regex.test(searchableText))
      .map(p => p.label);

    return res.json({
      fileName: name,
      fileSize: size,
      fileType: type,
      hashSha256,
      hashMd5,
      extractedProperties: extractedProps,
      suspectMatches,
      aiTraceFound: suspectMatches.length > 0
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * UNIFIED SCAN ENDPOINT — Production AI Text & Document Detection
 */
app.post('/api/scan', heavyLimiter, upload.single('file'), async (req, res, next) => {
  const socketId = req.body?.socketId || req.headers['x-socket-id'];
  const socket = socketId ? io.sockets.sockets.get(socketId) : null;
  const proMode = req.body?.proMode === 'true' || req.body?.proMode === true;
  const fastCheck = req.body?.fastCheck === 'true' || req.body?.fastCheck === true;
  const excludeQuotes = req.body?.excludeQuotes !== 'false' && req.body?.excludeQuotes !== false;
  const excludeReferences = req.body?.excludeReferences !== 'false' && req.body?.excludeReferences !== false;
  const excludeShort = req.body?.excludeShort !== 'false' && req.body?.excludeShort !== false;

  const emitProgress = (data) => {
    if (socket) socket.emit('scan:progress', data);
  };

  try {
    let rawText = '';
    let fileName = 'Raw Text Input';
    let fileType = 'text/plain';
    let fileBuffer = null;
    let isPdf = false;
    let pdfBlocks = null;

    emitProgress({ stage: 'parsing', percent: 5, message: 'Parsing document...' });

    if (req.file) {
      fileName = req.file.originalname;
      fileType = req.file.mimetype;
      fileBuffer = req.file.buffer;
      const extracted = await extractDocumentFromBuffer(req.file.buffer, fileType, fileName);
      rawText = extracted.text;
      isPdf = extracted.isPdf;
      pdfBlocks = extracted.pdfBlocks;
    } else if (typeof req.body?.text === 'string' && req.body.text.length > 0) {
      rawText = req.body.text;
    } else {
      return res.status(400).json({ error: 'No file or text provided' });
    }

    if (!rawText || rawText.trim().length === 0) {
      return res.status(400).json({ error: 'Extracted text content is empty' });
    }

    // Cache key incorporates raw text AND scan/filter parameters so modes never poison cache
    const cacheKey = buildScanCacheKey({
      rawText,
      proMode,
      fastCheck,
      excludeQuotes,
      excludeReferences,
      excludeShort
    });

    const cachedScan = findScanByHash(cacheKey);
    if (cachedScan?.result_json) {
      emitProgress({ stage: 'complete', percent: 100, message: 'Cached result found!' });
      const cachedResult = JSON.parse(cachedScan.result_json);
      cachedResult.cached = true;
      cachedResult.scanId = cachedScan.id;
      cachedResult.fileName = fileName;
      return res.json({
        ...cachedResult,
        ...signScanAccessToken(cachedScan.id)
      });
    }

    emitProgress({ stage: 'extracting', percent: 15, message: 'Extracting text blocks...' });

    const pipelineResult = processTextIntoBlocks(rawText, {
      excludeQuotes,
      excludeReferences,
      excludeShort,
      pdfBlocks
    });

    const scoredBlocks = await classifyBlocks(
      pipelineResult.blocks,
      proMode,
      fastCheck,
      (progress) => {
        const pct = 25 + Math.round((progress.current / progress.total) * 55);
        emitProgress({
          stage: 'inference',
          percent: pct,
          message: `Analyzing block ${progress.current}/${progress.total}...`
        });
      }
    );

    const aiSimilarityIndex = calculateSimilarityIndex(scoredBlocks);
    const flaggedBlocks = scoredBlocks.filter(
      b => !b.exclude && b.aiProbability !== null && b.aiProbability >= 50
    ).length;

    const localMetrics = analyzeTextLocally(rawText);

    emitProgress({ stage: 'audit', percent: 85, message: 'Running AI Deep Audit...' });

    let aiAuditExplanation = null;
    if (!fastCheck && getKey()) {
      try {
        aiAuditExplanation = await auditTextWithAI(
          rawText,
          { ...localMetrics, aiProbability: aiSimilarityIndex },
          proMode
        );
      } catch (err) {
        console.warn('[Scan] OpenRouter audit failed:', err.message);
      }
    }

    const scanId = uuidv4();
    const timestamp = new Date().toISOString();

    let verdict = 'Likely Human';
    if (aiSimilarityIndex >= 70) verdict = 'Likely AI-Generated';
    else if (aiSimilarityIndex >= 40) verdict = 'Mixed / Suspect';

    const scanResult = {
      scanId,
      fileName,
      fileType,
      aiSimilarityIndex,
      verdict,
      blocks: scoredBlocks,
      totalBlocks: pipelineResult.totalBlocks,
      flaggedBlocks,
      excludedBlocks: pipelineResult.excludedBlocks,
      totalWords: pipelineResult.totalWords,
      localMetrics: {
        burstiness: localMetrics.metrics?.burstiness ?? 0,
        burstinessCv: localMetrics.metrics?.burstinessCv ?? 0,
        perplexity: localMetrics.metrics?.perplexity ?? 0,
        lexicalRichness: localMetrics.metrics?.lexicalRichness ?? 0,
        avgWordLength: localMetrics.metrics?.avgWordLength ?? 0,
        wordsCount: localMetrics.metrics?.wordsCount ?? pipelineResult.totalWords,
        flaggedWords: localMetrics.flaggedWords || []
      },
      aiAuditExplanation,
      proMode,
      fastCheck,
      cached: false,
      pdfStatus: { reportReady: false, highlightedReady: false },
      timestamp
    };

    emitProgress({ stage: 'saving', percent: 92, message: 'Saving results & generating PDFs...' });

    saveScanResult({
      id: scanId,
      fileHashSha256: cacheKey,
      fileName,
      fileType,
      aiSimilarityIndex,
      totalBlocks: pipelineResult.totalBlocks,
      flaggedBlocks,
      excludedBlocks: pipelineResult.excludedBlocks,
      resultJson: scanResult
    });

    // Generate PDFs asynchronously and await before returning so immediate downloads never 404
    const outputDir = getOutputDir();
    let reportPath = null;
    let highlightedPath = null;

    try {
      const reportBytes = await generateReport(scanResult);
      reportPath = path.join(outputDir, `${scanId}_report.pdf`);
      await fsp.writeFile(reportPath, reportBytes);
      scanResult.pdfStatus.reportReady = true;
    } catch (pdfErr) {
      console.error('[Scan] Report PDF generation failed:', pdfErr.message);
    }

    if (isPdf && fileBuffer) {
      try {
        const highlightedBytes = await createHighlightedPdf(fileBuffer, scoredBlocks);
        highlightedPath = path.join(outputDir, `${scanId}_highlighted.pdf`);
        await fsp.writeFile(highlightedPath, highlightedBytes);
        scanResult.pdfStatus.highlightedReady = true;
      } catch (hlErr) {
        console.warn('[Scan] Highlighted PDF generation failed:', hlErr.message);
      }
    }

    updateScanPaths(scanId, highlightedPath, reportPath);
    pruneOldOutputs(); // Best-effort non-blocking retention cleanup

    emitProgress({ stage: 'complete', percent: 100, message: 'Scan complete!' });
    return res.json({
      ...scanResult,
      ...signScanAccessToken(scanId)
    });
  } catch (error) {
    emitProgress({ stage: 'error', percent: 0, message: error.message });
    return next(error);
  }
});

/**
 * Rewrite / humanize text endpoint
 */
app.post('/api/humanize', heavyLimiter, async (req, res, next) => {
  const { text, proMode } = req.body || {};
  if (typeof text !== 'string' || text.trim().length === 0) {
    return res.status(400).json({ error: 'Text content is empty' });
  }

  try {
    const result = await humanizeTextWithAI(text, proMode === 'true' || proMode === true);
    const localCheck = analyzeTextLocally(result.text);
    return res.json({
      ...result,
      localAiProbability: localCheck.aiProbability
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * Download endpoint for scan PDFs (enforces strict output directory containment)
 */
app.get('/api/scan/:scanId/download/:type', (req, res) => {
  const { scanId, type } = req.params;
  if (!SCAN_ID_REGEX.test(scanId)) {
    return res.status(400).json({ error: 'Invalid scan ID format.' });
  }
  if (!requireScanAccess(req, res, scanId)) return;

  const scan = getScanById(scanId);
  if (!scan) {
    return res.status(404).json({ error: 'Scan not found' });
  }

  let filePath = null;
  let downloadName = '';

  if (type === 'report') {
    filePath = scan.report_pdf_path;
    downloadName = `OmniDetect_Report_${scanId.slice(0, 8)}.pdf`;
  } else if (type === 'highlighted') {
    filePath = scan.highlighted_pdf_path;
    downloadName = `OmniDetect_Highlighted_${scanId.slice(0, 8)}.pdf`;
  } else {
    return res.status(400).json({ error: 'Invalid download type. Use "report" or "highlighted".' });
  }

  if (!filePath) {
    return res.status(404).json({ error: `${type} PDF is not available for this scan.` });
  }

  const outputRoot = path.resolve(getOutputDir()) + path.sep;
  const resolvedPath = path.resolve(filePath);
  if (!resolvedPath.startsWith(outputRoot)) {
    return res.status(403).json({ error: 'Forbidden file path.' });
  }

  if (!fs.existsSync(resolvedPath)) {
    return res.status(404).json({ error: `${type} PDF file was cleaned up or is missing.` });
  }

  return res.download(resolvedPath, downloadName);
});

/**
 * Get scan result by ID
 */
app.get('/api/scan/:scanId', (req, res) => {
  const { scanId } = req.params;
  if (!SCAN_ID_REGEX.test(scanId)) {
    return res.status(400).json({ error: 'Invalid scan ID format.' });
  }
  if (!requireScanAccess(req, res, scanId)) return;

  const scan = getScanById(scanId);
  if (!scan) return res.status(404).json({ error: 'Scan not found' });

  const result = scan.result_json ? JSON.parse(scan.result_json) : {};
  result.scanId = scan.id;
  result.pdfStatus = {
    reportReady: Boolean(scan.report_pdf_path && fs.existsSync(scan.report_pdf_path)),
    highlightedReady: Boolean(scan.highlighted_pdf_path && fs.existsSync(scan.highlighted_pdf_path))
  };
  return res.json(result);
});

/**
 * Centralized JSON error handler (handles Multer, body-parser, CORS, and domain errors).
 */
app.use((err, req, res, _next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: `File exceeds the ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB limit.` });
    }
    return res.status(400).json({ error: `Upload error: ${err.message}` });
  }

  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request payload exceeds size limit (5 MB max for JSON).' });
  }

  if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400)) {
    return res.status(400).json({ error: 'Malformed JSON request body.' });
  }

  const statusCode = err?.statusCode || err?.status || 500;
  if (statusCode >= 500) {
    console.error('[Server Error]', err);
  }
  return res.status(statusCode).json({
    error: statusCode >= 500 ? 'Internal server error' : (err.message || 'Request failed')
  });
});

io.on('connection', (socket) => {
  console.log(`[WebSocket] Client connected: ${socket.id}`);
  socket.on('disconnect', () => {
    console.log(`[WebSocket] Client disconnected: ${socket.id}`);
  });
});

function startServer(port = PORT, host = HOST) {
  initDatabase();
  getOutputDir();
  return server.listen(port, host, () => {
    console.log(`[OmniDetect AI] Backend server listening on http://${host}:${port}`);
    console.log('[OmniDetect AI] WebSocket ready for real-time progress');
  });
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMainModule) {
  startServer();

  const shutdown = (signal) => {
    console.log(`[OmniDetect AI] Received ${signal}, shutting down...`);
    server.close(() => {
      closeDatabase();
      process.exit(0);
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

export { app, server, io, startServer };
