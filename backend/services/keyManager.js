import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_CONFIG_DIR = path.resolve(__dirname, '..', 'config');
const EXPIRE_LIMIT = 24 * 60 * 60 * 1000; // 24 hours
const KEY_PREFIX = 'sk-or-v1-';

function getConfigPaths() {
  const configDir = process.env.OMNIDETECT_CONFIG_DIR
    ? path.resolve(process.env.OMNIDETECT_CONFIG_DIR)
    : DEFAULT_CONFIG_DIR;
  return {
    configDir,
    storePath: path.join(configDir, 'secure_store.json'),
    keyPath: path.join(configDir, 'store.key')
  };
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

function getSecretKey() {
  const { configDir, keyPath } = getConfigPaths();
  ensureDir(configDir);
  if (fs.existsSync(keyPath)) {
    const existing = fs.readFileSync(keyPath);
    if (existing.length === 32) {
      return existing;
    }
    throw new Error('Corrupted encryption key file length; expected 32 bytes.');
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, key, { mode: 0o600 });
  return key;
}

function getEnvKeys() {
  if (!process.env.OPENROUTER_API_KEY) return [];
  return parseProviderKeys(process.env.OPENROUTER_API_KEY).valid;
}

function parseProviderKeys(apiKeysInput) {
  const rawTokens = Array.isArray(apiKeysInput)
    ? apiKeysInput.filter(k => typeof k === 'string').flatMap(k => k.split(/[\n,\s;]+/))
    : typeof apiKeysInput === 'string'
      ? apiKeysInput.split(/[\n,\s;]+/)
      : [];

  const trimmed = rawTokens.map(k => k.trim()).filter(Boolean);
  const valid = [...new Set(trimmed.filter(k => k.startsWith(KEY_PREFIX)))];
  const ignoredCount = trimmed.length - trimmed.filter(k => k.startsWith(KEY_PREFIX)).length;
  return { valid, ignoredCount, totalTokens: trimmed.length };
}

export function encrypt(text) {
  const key = getSecretKey();
  const iv = crypto.randomBytes(12); // Recommended 96-bit nonce for AES-GCM
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag();
  return {
    alg: 'aes-256-gcm',
    iv: iv.toString('hex'),
    authTag: authTag.toString('hex'),
    encryptedData: encrypted,
    savedAt: Date.now()
  };
}

export function decrypt(encryptedObj) {
  if (
    !encryptedObj ||
    encryptedObj.alg !== 'aes-256-gcm' ||
    !encryptedObj.encryptedData ||
    !encryptedObj.iv ||
    !encryptedObj.authTag
  ) {
    return null;
  }

  if (typeof encryptedObj.savedAt !== 'number' || Date.now() - encryptedObj.savedAt > EXPIRE_LIMIT) {
    saveKey(null); // Auto-wipe expired store
    return null;
  }

  try {
    const key = getSecretKey();
    const iv = Buffer.from(encryptedObj.iv, 'hex');
    const authTag = Buffer.from(encryptedObj.authTag, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    let decrypted = decipher.update(encryptedObj.encryptedData, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  } catch (err) {
    console.error('[KeyManager] Decryption or authentication check failed:', err.message);
    return null;
  }
}

function readStoredKeys() {
  const { storePath } = getConfigPaths();
  if (!fs.existsSync(storePath)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    const decryptedJson = decrypt(data);
    if (!decryptedJson) return [];
    const parsed = JSON.parse(decryptedJson);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Saves one or multiple OpenRouter API keys encrypted with AES-256-GCM.
 * Pass null, '', or [] to explicitly clear the local store.
 * Throws a 400 error if non-empty input contains no valid `sk-or-v1-` keys.
 */
export function saveKey(apiKeysInput) {
  const { configDir, storePath } = getConfigPaths();
  ensureDir(configDir);

  const isExplicitClear =
    apiKeysInput === null ||
    apiKeysInput === undefined ||
    (typeof apiKeysInput === 'string' && apiKeysInput.trim().length === 0) ||
    (Array.isArray(apiKeysInput) && apiKeysInput.length === 0);

  if (isExplicitClear) {
    if (fs.existsSync(storePath)) {
      fs.unlinkSync(storePath);
    }
    return {
      savedCount: 0,
      ignoredCount: 0,
      cleared: true,
      envOverridesStore: getEnvKeys().length > 0
    };
  }

  const { valid, ignoredCount } = parseProviderKeys(apiKeysInput);
  if (valid.length === 0) {
    const err = new Error(`No valid OpenRouter API keys found. Keys must start with "${KEY_PREFIX}".`);
    err.statusCode = 400;
    throw err;
  }

  const encrypted = encrypt(JSON.stringify(valid));
  fs.writeFileSync(storePath, JSON.stringify(encrypted), { mode: 0o600 });

  return {
    savedCount: valid.length,
    ignoredCount,
    cleared: false,
    envOverridesStore: getEnvKeys().length > 0
  };
}

/**
 * Returns active API keys. Environment variable OPENROUTER_API_KEY takes precedence over local store.
 */
export function getKeys() {
  const envKeys = getEnvKeys();
  if (envKeys.length > 0) {
    return envKeys;
  }
  return readStoredKeys();
}

/**
 * Returns metadata about key configuration without ever exposing key material.
 */
export function getKeyStatus() {
  const envKeys = getEnvKeys();
  if (envKeys.length > 0) {
    return {
      hasKey: true,
      count: envKeys.length,
      source: 'env',
      envOverridesStore: true
    };
  }
  const stored = readStoredKeys();
  return {
    hasKey: stored.length > 0,
    count: stored.length,
    source: stored.length > 0 ? 'store' : 'none',
    envOverridesStore: false
  };
}

/**
 * Returns the first available key (compatibility helper).
 */
export function getKey() {
  const keys = getKeys();
  return keys.length > 0 ? keys[0] : null;
}

export { getConfigPaths };
