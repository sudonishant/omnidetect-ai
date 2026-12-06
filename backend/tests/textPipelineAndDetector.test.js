import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeTextLocally } from '../services/textDetector.js';
import { processTextIntoBlocks } from '../services/textPipeline.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

describe('textDetector & textPipeline', () => {
  it('detects multi-word AI transition phrases and calculates avgWordLength', () => {
    const aiSample = [
      'In conclusion, furthermore, modern paradigms signify a pivotal and revolutionary transformation.',
      'In summary, moreover, it is important to note that this comprehensive framework fosters seamless synergy.',
      'Consequently, this invaluable tapestry remains a testament to unprecedented meticulous precision.'
    ].join(' ');

    const res = analyzeTextLocally(aiSample);
    assert.equal(typeof res.aiProbability, 'number');
    assert.ok(res.aiProbability >= 50, `Expected high AI probability, got ${res.aiProbability}`);
    assert.equal(typeof res.metrics.avgWordLength, 'number');
    assert.ok(res.metrics.avgWordLength > 5);

    const flaggedKeywords = res.flaggedWords.map(w => w.keyword.toLowerCase());
    assert.ok(res.metrics.transDensity > 0, `Expected positive transDensity for multi-word transitions, got ${res.metrics.transDensity}`);
    assert.ok(flaggedKeywords.includes('in summary'), `Expected "in summary" in ${JSON.stringify(flaggedKeywords)}`);
    assert.ok(flaggedKeywords.includes('in conclusion'), `Expected "in conclusion" in ${JSON.stringify(flaggedKeywords)}`);
  });

  it('detects References header BEFORE collapsing newlines so citations are excluded', () => {
    const doc = [
      'This opening paragraph discusses field observations gathered from three independent coastal weather stations over fourteen months.',
      'References\n[1] Smith, J. (2024). Coastal Meteorology Review, 12(4), 101-120.\n[2] Patel, R. (2025). Ocean Temperature Variance.',
      '[3] Lee, K. (2026). Atmospheric Sensor Calibration Procedures in Practice.'
    ].join('\n\n');

    const processed = processTextIntoBlocks(doc, {
      excludeQuotes: true,
      excludeReferences: true,
      excludeShort: true
    });

    assert.ok(processed.blocks.length >= 2);
    assert.equal(processed.blocks[0].exclude, false);
    const refBlocks = processed.blocks.slice(1);
    assert.ok(refBlocks.every(b => b.exclude && b.excludeReason === 'references'));
  });

  it('excludes quoted and short blocks based on options', () => {
    const doc = [
      'Short note.',
      '"This entire paragraph is enclosed inside quotation marks and should be treated as a direct citation from an earlier study."',
      'This regular body paragraph contains plenty of words explaining how measurements were verified without relying on quotation marks.'
    ].join('\n\n');

    const strict = processTextIntoBlocks(doc, {
      excludeQuotes: true,
      excludeShort: true,
      excludeReferences: true
    });
    assert.equal(strict.blocks[0].excludeReason, 'too_short');
    assert.equal(strict.blocks[1].excludeReason, 'quote');
    assert.equal(strict.blocks[2].exclude, false);

    const open = processTextIntoBlocks(doc, {
      excludeQuotes: false,
      excludeShort: false,
      excludeReferences: false
    });
    assert.ok(open.blocks.every(b => b.exclude === false));
  });

  it('preserves PDF pageNumber and bbox coordinates when pdfBlocks are supplied', () => {
    const pdfBlocks = [
      {
        text: 'First paragraph extracted from page one with enough words to pass the minimum length threshold comfortably.',
        pageNumber: 1,
        bbox: { x0: 50, y0: 700, x1: 540, y1: 730 }
      },
      {
        text: 'Second paragraph extracted from page two carrying exact bounding box metadata for visual PDF highlighting.',
        pageNumber: 2,
        bbox: { x0: 50, y0: 620, x1: 520, y1: 650 }
      }
    ];

    const processed = processTextIntoBlocks('', { pdfBlocks });
    assert.equal(processed.blocks.length, 2);
    assert.equal(processed.blocks[0].pageNumber, 1);
    assert.deepEqual(processed.blocks[0].bbox, pdfBlocks[0].bbox);
    assert.equal(processed.blocks[1].pageNumber, 2);
    assert.deepEqual(processed.blocks[1].bbox, pdfBlocks[1].bbox);
  });

  it('keeps the 4 pure-JS services byte-for-byte in sync between backend and frontend', () => {
    const sharedFiles = [
      'textDetector.js',
      'textPipeline.js',
      'pdfAnnotator.js',
      'reportGenerator.js'
    ];
    for (const file of sharedFiles) {
      const backendPath = path.join(repoRoot, 'backend/services', file);
      const frontendPath = path.join(repoRoot, 'frontend/src/services', file);
      assert.equal(
        fs.readFileSync(backendPath, 'utf8'),
        fs.readFileSync(frontendPath, 'utf8'),
        `Shared module drifted out of sync: ${file}`
      );
    }
  });
});
