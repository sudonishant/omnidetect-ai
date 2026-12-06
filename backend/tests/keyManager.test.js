import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnidetect-km-'));
const originalConfigDir = process.env.OMNIDETECT_CONFIG_DIR;
const originalEnvKey = process.env.OPENROUTER_API_KEY;

process.env.OMNIDETECT_CONFIG_DIR = tmpDir;
delete process.env.OPENROUTER_API_KEY;

const {
  saveKey,
  getKey,
  getKeys,
  getKeyStatus,
  getConfigPaths,
  encrypt,
  decrypt
} = await import('../services/keyManager.js');

describe('keyManager (AES-256-GCM)', () => {
  beforeEach(() => {
    delete process.env.OPENROUTER_API_KEY;
    saveKey(null);
  });

  after(() => {
    if (originalConfigDir === undefined) delete process.env.OMNIDETECT_CONFIG_DIR;
    else process.env.OMNIDETECT_CONFIG_DIR = originalConfigDir;
    if (originalEnvKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = originalEnvKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('encrypts and stores valid sk-or-v1- keys with AES-256-GCM and 0600 permissions', () => {
    const k1 = 'sk-or-v1-test-alpha-111111';
    const k2 = 'sk-or-v1-test-beta-222222';
    const res = saveKey(`${k1}\n${k2}\n${k1}\ninvalid-token`);

    assert.equal(res.savedCount, 2);
    assert.equal(res.ignoredCount, 1);
    assert.equal(res.cleared, false);

    assert.deepEqual(getKeys(), [k1, k2]);
    assert.equal(getKey(), k1);
    assert.deepEqual(getKeyStatus(), {
      hasKey: true,
      count: 2,
      source: 'store',
      envOverridesStore: false
    });

    const { storePath, keyPath } = getConfigPaths();
    const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    assert.equal(raw.alg, 'aes-256-gcm');
    assert.equal(Buffer.from(raw.iv, 'hex').length, 12);
    assert.equal(Buffer.from(raw.authTag, 'hex').length, 16);
    assert.ok(!raw.encryptedData.includes(k1));

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(storePath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
    }
  });

  it('rejects non-empty input with no valid prefix and preserves existing keys', () => {
    saveKey('sk-or-v1-existing-key-123');
    assert.throws(
      () => saveKey('sk-invalid-prefix-only'),
      (err) => err.statusCode === 400 && /sk-or-v1-/.test(err.message)
    );
    assert.deepEqual(getKeys(), ['sk-or-v1-existing-key-123']);
  });

  it('explicitly clears stored keys on null, empty string, or empty array', () => {
    for (const clearVal of [null, '', '   ', []]) {
      saveKey('sk-or-v1-temp-key-999');
      const res = saveKey(clearVal);
      assert.equal(res.cleared, true);
      assert.equal(res.savedCount, 0);
      assert.deepEqual(getKeys(), []);
      assert.equal(getKey(), null);
      assert.equal(getKeyStatus().hasKey, false);
    }
  });

  it('rejects tampered AES-GCM ciphertext or authTag', () => {
    const payload = encrypt('super-secret');
    assert.equal(decrypt(payload), 'super-secret');

    const flippedByte = (parseInt(payload.authTag.slice(0, 2), 16) ^ 0xff)
      .toString(16)
      .padStart(2, '0');
    const tampered = { ...payload, authTag: flippedByte + payload.authTag.slice(2) };
    assert.equal(decrypt(tampered), null);
  });

  it('prioritizes OPENROUTER_API_KEY env var over local store', () => {
    saveKey('sk-or-v1-store-key');
    process.env.OPENROUTER_API_KEY = 'sk-or-v1-env-1, sk-or-v1-env-2, bad-token';
    assert.deepEqual(getKeys(), ['sk-or-v1-env-1', 'sk-or-v1-env-2']);
    assert.deepEqual(getKeyStatus(), {
      hasKey: true,
      count: 2,
      source: 'env',
      envOverridesStore: true
    });
  });
});
