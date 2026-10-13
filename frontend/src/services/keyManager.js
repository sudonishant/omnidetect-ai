/**
 * User-supplied API keys are kept in memory for this tab only.
 * Never bundle a shared encryption password or persist provider keys in localStorage.
 * Prefer an authenticated backend proxy with server-side provider credentials.
 */
let sessionKeys = [];
let savedAt = 0;
const EXPIRE_LIMIT = 24 * 60 * 60 * 1000;

function removeLegacyStore() {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem('omnidetect_secure_keys');
  } catch (_) {
    // Storage can be unavailable; never fall back to persistent storage.
  }
}
removeLegacyStore();

export async function saveKeys(apiKeysInput) {
  removeLegacyStore();
  const values = Array.isArray(apiKeysInput)
    ? apiKeysInput
    : typeof apiKeysInput === 'string' ? apiKeysInput.split(/[\n,\s;]+/) : [];
  sessionKeys = values.filter(key => typeof key === 'string')
    .map(key => key.trim())
    .filter(key => key.startsWith('sk-or-v1-'));
  savedAt = sessionKeys.length ? Date.now() : 0;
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
