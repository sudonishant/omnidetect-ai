import { saveKey, getKeys } from '../services/keyManager.js';

// Supply freshly rotated keys through a server-side environment variable only.
const actualKeys = (process.env.OPENROUTER_API_KEY || '')
  .split(/[\n,\s;]+/)
  .map(key => key.trim())
  .filter(Boolean);

if (actualKeys.length === 0) {
  throw new Error('OPENROUTER_API_KEY must be configured outside source control');
}

saveKey(actualKeys);
console.log(`Saved ${getKeys().length} provider key(s); values are never logged.`);
export default actualKeys;
