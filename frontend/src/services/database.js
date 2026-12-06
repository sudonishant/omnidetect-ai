/**
 * database.js — Client-side scan history cache in browser localStorage.
 * Handles QuotaExceededError and restricted storage safely without breaking active scans.
 */

const STORAGE_KEY = 'omnidetect_scans';
const MAX_CACHED_SCANS = 25;

function getScans() {
  if (typeof window === 'undefined') return [];
  try {
    const data = window.localStorage.getItem(STORAGE_KEY);
    if (!data) return [];
    const parsed = JSON.parse(data);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveScans(scans) {
  if (typeof window === 'undefined') return false;
  const trimmed = scans.slice(-MAX_CACHED_SCANS);
  // Evict oldest records progressively if localStorage quota is tight
  for (let start = 0; start <= trimmed.length; start++) {
    try {
      const candidate = trimmed.slice(start);
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(candidate));
      return true;
    } catch (err) {
      if (start === trimmed.length) {
        console.warn('[Database] Unable to persist scan cache in localStorage:', err?.message || err);
        return false;
      }
    }
  }
  return false;
}

export function initDatabase() {
  return true;
}

export function findScanByHash(sha256Hash) {
  if (!sha256Hash) return null;
  const scans = getScans();
  return scans.find(s => s.file_hash_sha256 === sha256Hash) || null;
}

export function saveScanResult(scanData) {
  if (!scanData) return false;
  const recordId = scanData.id || scanData.scanId || `scan_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const scans = getScans();

  const dbRecord = {
    id: recordId,
    file_hash_sha256: scanData.fileHashSha256 || '',
    file_name: scanData.fileName || '',
    file_type: scanData.fileType || '',
    ai_similarity_index: scanData.aiSimilarityIndex ?? 0,
    total_blocks: scanData.totalBlocks ?? 0,
    flagged_blocks: scanData.flaggedBlocks ?? 0,
    excluded_blocks: scanData.excludedBlocks ?? 0,
    result_json: JSON.stringify({ ...scanData, scanId: recordId }),
    highlighted_pdf_path: null,
    report_pdf_path: null,
    created_at: scanData.timestamp || new Date().toISOString()
  };

  // Deduplicate by valid record ID or identical cache key only
  const filtered = scans.filter(
    s => s && s.id && s.id !== recordId && (!dbRecord.file_hash_sha256 || s.file_hash_sha256 !== dbRecord.file_hash_sha256)
  );
  filtered.push(dbRecord);
  return saveScans(filtered);
}

export function getScanById(scanId) {
  if (!scanId) return null;
  const scans = getScans();
  return scans.find(s => s.id === scanId) || null;
}

export function updateScanPaths(scanId, highlightedPdfBase64, reportPdfBase64) {
  if (!scanId) return false;
  const scans = getScans();
  const index = scans.findIndex(s => s.id === scanId);
  if (index !== -1) {
    scans[index].highlighted_pdf_path = highlightedPdfBase64;
    scans[index].report_pdf_path = reportPdfBase64;
    return saveScans(scans);
  }
  return false;
}
