/**
 * User-supplied API keys are kept strictly in memory for the current browser tab only.
 * Keys are never written to localStorage or sessionStorage and clear on reload or after 24h.
 * Prefer the Express backend proxy with server-side OPENROUTER_API_KEY in production.
 */
let sessionKeys = [];
let savedAt = 0;
const EXPIRE_LIMIT = 24 * 60 * 60 * 1000;
const KEY_PREFIX = 'sk-or-v1-';

function removeLegacyStore() {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem('omnidetect_secure_keys');
  } catch {
    // Storage may be unavailable in private/sandboxed contexts.
  }
}
removeLegacyStore();

/**
 * Loads one or more OpenRouter API keys into tab-only memory.
 * Pass null, '', or [] to explicitly clear keys.
 * Throws if non-empty input contains zero valid `sk-or-v1-` keys (preserves existing keys).
 */
export async function saveKeys(apiKeysInput) {
  removeLegacyStore();

  const isExplicitClear =
    apiKeysInput === null ||
    apiKeysInput === undefined ||
    (typeof apiKeysInput === 'string' && apiKeysInput.trim().length === 0) ||
    (Array.isArray(apiKeysInput) && apiKeysInput.length === 0);

  if (isExplicitClear) {
    sessionKeys = [];
    savedAt = 0;
    return { savedCount: 0, ignoredCount: 0, cleared: true };
  }

  const rawValues = Array.isArray(apiKeysInput)
    ? apiKeysInput.filter(k => typeof k === 'string').flatMap(k => k.split(/[\n,\s;]+/))
    : typeof apiKeysInput === 'string'
      ? apiKeysInput.split(/[\n,\s;]+/)
      : [];

  const trimmed = rawValues.map(key => key.trim()).filter(Boolean);
  const valid = [...new Set(trimmed.filter(key => key.startsWith(KEY_PREFIX)))];
  const ignoredCount = trimmed.length - trimmed.filter(key => key.startsWith(KEY_PREFIX)).length;

  if (valid.length === 0) {
    throw new Error(`No valid OpenRouter API keys found. Keys must start with "${KEY_PREFIX}".`);
  }

  sessionKeys = valid;
  savedAt = Date.now();
  return { savedCount: valid.length, ignoredCount, cleared: false };
}

export async function getKeys() {
  removeLegacyStore();
  if (!savedAt || Date.now() - savedAt > EXPIRE_LIMIT) {
    sessionKeys = [];
    savedAt = 0;
  }
  return [...sessionKeys];
}

export async function getKey() {
  const keys = await getKeys();
  return keys[0] || null;
}
