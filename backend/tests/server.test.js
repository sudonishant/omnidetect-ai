import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omnidetect-srv-'));
const ADMIN_TOKEN = 'test-admin-secret-token-2026';

process.env.OMNIDETECT_CONFIG_DIR = path.join(tmpRoot, 'config');
process.env.OMNIDETECT_DB_PATH = path.join(tmpRoot, 'test.sqlite');
process.env.OMNIDETECT_OUTPUT_DIR = path.join(tmpRoot, 'outputs');
process.env.ADMIN_API_TOKEN = ADMIN_TOKEN;
process.env.ALLOWED_ORIGINS = 'https://allowed.example.com';
process.env.DISABLE_RATE_LIMIT = 'true';
delete process.env.OPENROUTER_API_KEY;
delete process.env.HF_API_TOKEN;

const { server } = await import('../server.js');
const { closeDatabase } = await import('../services/database.js');

let baseUrl = '';

describe('Express API integration', () => {
  before(async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    closeDatabase();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('serves GET /api/health with security headers', async () => {
    const resp = await fetch(`${baseUrl}/api/health`);
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(resp.headers.get('x-frame-options'), 'DENY');
    assert.equal(resp.headers.get('referrer-policy'), 'no-referrer');

    const body = await resp.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.hasOpenRouterKey, false);
  });

  it('enforces ALLOWED_ORIGINS CORS allowlist', async () => {
    const allowed = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://allowed.example.com' }
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://allowed.example.com');

    const blocked = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://evil.example.org' }
    });
    assert.equal(blocked.status, 403);
  });

  it('protects POST /api/settings/key with ADMIN_API_TOKEN and validates key format', async () => {
    const unauth = await fetch(`${baseUrl}/api/settings/key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKeys: 'sk-or-v1-unauth' })
    });
    assert.equal(unauth.status, 401);

    const wrong = await fetch(`${baseUrl}/api/settings/key`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': 'wrong-token'
      },
      body: JSON.stringify({ apiKeys: 'sk-or-v1-wrong' })
    });
    assert.equal(wrong.status, 401);

    const missingField = await fetch(`${baseUrl}/api/settings/key`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': ADMIN_TOKEN
      },
      body: JSON.stringify({})
    });
    assert.equal(missingField.status, 400);

    const invalidKey = await fetch(`${baseUrl}/api/settings/key`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': ADMIN_TOKEN
      },
      body: JSON.stringify({ apiKeys: 'bad-prefix-key' })
    });
    assert.equal(invalidKey.status, 400);

    const ok = await fetch(`${baseUrl}/api/settings/key`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ADMIN_TOKEN}`
      },
      body: JSON.stringify({ apiKeys: 'sk-or-v1-valid-admin-test' })
    });
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.savedCount, 1);

    // Clear after test so later scan tests stay strictly offline
    const cleared = await fetch(`${baseUrl}/api/settings/key`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': ADMIN_TOKEN
      },
      body: JSON.stringify({ apiKeys: '' })
    });
    assert.equal(cleared.status, 200);
  });

  it('scans text via POST /api/scan, separates cache by options, and serves PDF report download', async () => {
    const text = 'This comprehensive evaluation demonstrates how empirical coastal measurements improve seasonal drought modeling across regional river basins.';

    const firstResp = await fetch(`${baseUrl}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, fastCheck: true, proMode: false })
    });
    assert.equal(firstResp.status, 200);
    const first = await firstResp.json();
    assert.equal(first.cached, false);
    assert.ok(first.scanId);
    assert.ok(first.accessToken);
    assert.equal(first.pdfStatus?.reportReady, true);

    // Identical options hit cache
    const cachedResp = await fetch(`${baseUrl}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, fastCheck: true, proMode: false })
    });
    const cached = await cachedResp.json();
    assert.equal(cached.cached, true);
    assert.equal(cached.scanId, first.scanId);
    assert.ok(cached.accessToken);

    // Different option bypasses cache
    const diffResp = await fetch(`${baseUrl}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, fastCheck: true, proMode: true })
    });
    const diff = await diffResp.json();
    assert.equal(diff.cached, false);
    assert.notEqual(diff.scanId, first.scanId);

    // OD-001: UUID alone (missing/tampered token) must be rejected with 403
    const unauthGet = await fetch(`${baseUrl}/api/scan/${first.scanId}`);
    assert.equal(unauthGet.status, 403);
    const unauthPdf = await fetch(`${baseUrl}/api/scan/${first.scanId}/download/report`);
    assert.equal(unauthPdf.status, 403);
    const badTokPdf = await fetch(`${baseUrl}/api/scan/${first.scanId}/download/report`, {
      headers: { 'X-Scan-Token': '9999999999999.tampered' }
    });
    assert.equal(badTokPdf.status, 403);

    // Valid token allows fetching metadata and report PDF
    const authGet = await fetch(`${baseUrl}/api/scan/${first.scanId}`, {
      headers: { 'X-Scan-Token': first.accessToken }
    });
    assert.equal(authGet.status, 200);

    // Download generated forensic report PDF with valid capability token
    const pdfResp = await fetch(`${baseUrl}/api/scan/${first.scanId}/download/report`, {
      headers: { 'X-Scan-Token': first.accessToken }
    });
    assert.equal(pdfResp.status, 200);
    assert.equal(pdfResp.headers.get('content-type'), 'application/pdf');
    const pdfBuf = Buffer.from(await pdfResp.arrayBuffer());
    assert.equal(pdfBuf.subarray(0, 5).toString('ascii'), '%PDF-');

    // Reject invalid scanId traversal attempt
    const badIdResp = await fetch(`${baseUrl}/api/scan/..%2F..%2Fetc/download/report`);
    assert.equal(badIdResp.status, 400);
  });

  it('handles POST /api/detect/metadata cleanly for images without crashing', async () => {
    const png = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 40, g: 120, b: 200 } }
    }).png().toBuffer();

    const form = new FormData();
    form.append('file', new Blob([png], { type: 'image/png' }), 'probe.png');

    const resp = await fetch(`${baseUrl}/api/detect/metadata`, {
      method: 'POST',
      body: form
    });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.fileName, 'probe.png');
    assert.equal(typeof body.hashSha256, 'string');
    assert.equal(body.hashSha256.length, 64);
    assert.ok(body.extractedProperties);
    assert.equal(body.extractedProperties.width, 64);
  });

  it('rejects legacy .doc uploads on POST /api/scan with 400 JSON error', async () => {
    const form = new FormData();
    form.append('file', new Blob(['fake doc'], { type: 'application/msword' }), 'old.doc');

    const resp = await fetch(`${baseUrl}/api/scan`, {
      method: 'POST',
      body: form
    });
    assert.equal(resp.status, 400);
    const body = await resp.json();
    assert.match(body.error, /\.doc/i);
  });

  it('rewrites text on POST /api/humanize using local fallback and includes localAiProbability', async () => {
    const resp = await fetch(`${baseUrl}/api/humanize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Furthermore, we utilize pivotal tools to significantly foster unprecedented innovation.'
      })
    });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.ok(body.text.includes('Also'));
    assert.ok(body.text.includes('use'));
    assert.equal(typeof body.localAiProbability, 'number');
  });
});
