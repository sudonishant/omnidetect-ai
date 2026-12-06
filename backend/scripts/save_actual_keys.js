import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { saveKey } from '../services/keyManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load backend/.env when run from either repository root or backend/
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

// Supply freshly rotated keys through a server-side environment variable only.
const actualKeys = (process.env.OPENROUTER_API_KEY || '')
  .split(/[\n,\s;]+/)
  .map(key => key.trim())
  .filter(Boolean);

if (actualKeys.length === 0) {
  throw new Error('OPENROUTER_API_KEY must be configured outside source control');
}

const result = saveKey(actualKeys);
console.log(
  `Saved ${result.savedCount} valid provider key(s)` +
  (result.ignoredCount > 0 ? ` (${result.ignoredCount} invalid token(s) ignored)` : '') +
  '; values are never logged.'
);
export default result;
