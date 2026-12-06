/**
 * @fileoverview SQLite database service for OmniDetect AI.
 * Provides persistent storage for scan results using better-sqlite3.
 * @module services/database
 */

import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_DB_DIR = path.resolve(__dirname, '..', 'data');
const DEFAULT_DB_PATH = path.join(DEFAULT_DB_DIR, 'omnidetect.db');

/** @type {import('better-sqlite3').Database | null} */
let db = null;
let activeDbPath = null;

function resolveDbPath() {
  return process.env.OMNIDETECT_DB_PATH
    ? path.resolve(process.env.OMNIDETECT_DB_PATH)
    : DEFAULT_DB_PATH;
}

/**
 * Initializes (or re-initializes if path changed) the SQLite database connection
 * and ensures required tables and indexes exist.
 *
 * @param {string} [customPath] - Optional override path for the SQLite file.
 * @returns {import('better-sqlite3').Database}
 */
function initDatabase(customPath) {
  const targetPath = customPath ? path.resolve(customPath) : resolveDbPath();

  if (db && db.open && activeDbPath === targetPath) {
    return db;
  }

  if (db && db.open) {
    db.close();
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  db = new Database(targetPath);
  activeDbPath = targetPath;

  // Enable WAL mode for better concurrent read performance
  db.pragma('journal_mode = WAL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS scans (
      id TEXT PRIMARY KEY,
      file_hash_sha256 TEXT NOT NULL,
      file_name TEXT,
      file_type TEXT,
      ai_similarity_index REAL,
      total_blocks INTEGER,
      flagged_blocks INTEGER,
      excluded_blocks INTEGER,
      result_json TEXT,
      highlighted_pdf_path TEXT,
      report_pdf_path TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_file_hash ON scans(file_hash_sha256);
  `);

  console.log(`[Database] Initialized at ${targetPath}`);
  return db;
}

function getDb() {
  const targetPath = resolveDbPath();
  if (!db || !db.open || activeDbPath !== targetPath) {
    return initDatabase(targetPath);
  }
  return db;
}

/**
 * Closes the active database connection cleanly.
 */
function closeDatabase() {
  if (db && db.open) {
    db.close();
  }
  db = null;
  activeDbPath = null;
}

/**
 * Finds the most recent scan record matching a SHA-256 cache key.
 * @param {string} sha256Hash
 * @returns {object|undefined}
 */
function findScanByHash(sha256Hash) {
  const stmt = getDb().prepare(
    'SELECT * FROM scans WHERE file_hash_sha256 = ? ORDER BY created_at DESC LIMIT 1'
  );
  return stmt.get(sha256Hash);
}

/**
 * Persists a new scan result into the database.
 * @param {object} scanData
 * @returns {import('better-sqlite3').RunResult}
 */
function saveScanResult(scanData) {
  const stmt = getDb().prepare(`
    INSERT INTO scans (
      id, file_hash_sha256, file_name, file_type,
      ai_similarity_index, total_blocks, flagged_blocks, excluded_blocks,
      result_json, highlighted_pdf_path, report_pdf_path
    ) VALUES (
      @id, @fileHashSha256, @fileName, @fileType,
      @aiSimilarityIndex, @totalBlocks, @flaggedBlocks, @excludedBlocks,
      @resultJson, @highlightedPdfPath, @reportPdfPath
    )
  `);

  return stmt.run({
    id: scanData.id,
    fileHashSha256: scanData.fileHashSha256,
    fileName: scanData.fileName ?? null,
    fileType: scanData.fileType ?? null,
    aiSimilarityIndex: scanData.aiSimilarityIndex ?? null,
    totalBlocks: scanData.totalBlocks ?? null,
    flaggedBlocks: scanData.flaggedBlocks ?? null,
    excludedBlocks: scanData.excludedBlocks ?? null,
    resultJson: scanData.resultJson ? JSON.stringify(scanData.resultJson) : null,
    highlightedPdfPath: scanData.highlightedPdfPath ?? null,
    reportPdfPath: scanData.reportPdfPath ?? null
  });
}

/**
 * Retrieves a scan record by its unique scan ID.
 * @param {string} scanId
 * @returns {object|undefined}
 */
function getScanById(scanId) {
  const stmt = getDb().prepare('SELECT * FROM scans WHERE id = ?');
  return stmt.get(scanId);
}

/**
 * Updates the highlighted PDF and report PDF file paths for a given scan.
 * @param {string} scanId
 * @param {string|null} highlightedPdfPath
 * @param {string|null} reportPdfPath
 * @returns {import('better-sqlite3').RunResult}
 */
function updateScanPaths(scanId, highlightedPdfPath, reportPdfPath) {
  const stmt = getDb().prepare(`
    UPDATE scans
    SET highlighted_pdf_path = ?, report_pdf_path = ?
    WHERE id = ?
  `);
  return stmt.run(highlightedPdfPath, reportPdfPath, scanId);
}

export {
  getDb,
  initDatabase,
  closeDatabase,
  findScanByHash,
  saveScanResult,
  getScanById,
  updateScanPaths
};
