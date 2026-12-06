import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

const origHfToken = process.env.HF_API_TOKEN;
const origOrKey = process.env.OPENROUTER_API_KEY;

delete process.env.HF_API_TOKEN;
delete process.env.OPENROUTER_API_KEY;

const {
  parseClassifierJson,
  testHfConnectivity,
  resetHfAvailability,
  classifyBlocks,
  calculateSimilarityIndex
} = await import('../services/aiInferenceEngine.js');

describe('aiInferenceEngine', () => {
  beforeEach(() => {
    delete process.env.HF_API_TOKEN;
    resetHfAvailability();
  });

  after(() => {
    if (origHfToken === undefined) delete process.env.HF_API_TOKEN;
    else process.env.HF_API_TOKEN = origHfToken;
    if (origOrKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = origOrKey;
  });

  it('parses raw and markdown-fenced JSON and clamps aiProbability to [0, 100]', () => {
    assert.deepEqual(
      parseClassifierJson('{"aiProbability": 72.345, "reason": "uniform cadence"}'),
      { aiProbability: 72.35, reason: 'uniform cadence' }
    );
    assert.deepEqual(
      parseClassifierJson('```json\n{"aiProbability": 140, "reason": "high"}\n```'),
      { aiProbability: 100, reason: 'high' }
    );
    assert.deepEqual(
      parseClassifierJson('```\n{"aiProbability": -12}\n```'),
      { aiProbability: 0, reason: 'linguistic audit' }
    );
    assert.equal(parseClassifierJson('not json'), null);
    assert.equal(parseClassifierJson('{"aiProbability": "NaN"}'), null);
  });

  it('skips Hugging Face router calls cleanly when HF_API_TOKEN is unset', async () => {
    const ok = await testHfConnectivity();
    assert.equal(ok, false);
  });

  it('supports both 3-argument and 4-argument classifyBlocks signatures', async () => {
    const blocks = [
      { blockIndex: 0, text: 'First normal block with sufficient length to be classified locally by the seven-metric heuristic.', wordCount: 15, exclude: false },
      { blockIndex: 1, text: 'Short', wordCount: 1, exclude: true, excludeReason: 'too_short' }
    ];

    const calls3 = [];
    const res3 = await classifyBlocks(blocks, false, (p) => calls3.push(p));
    assert.equal(res3[0].source, 'local_heuristic');
    assert.equal(typeof res3[0].aiProbability, 'number');
    assert.equal(res3[1].aiProbability, null);
    assert.ok(calls3.length >= 1);
    assert.equal(calls3[calls3.length - 1].percent, 100);

    const calls4 = [];
    const res4 = await classifyBlocks(blocks, false, true, (p) => calls4.push(p));
    assert.equal(res4[0].source, 'local_heuristic');
    assert.ok(calls4.length >= 1);
  });

  it('computes word-count-weighted similarity index ignoring excluded blocks', () => {
    const idx = calculateSimilarityIndex([
      { wordCount: 10, aiProbability: 80, exclude: false },
      { wordCount: 30, aiProbability: 40, exclude: false },
      { wordCount: 100, aiProbability: 100, exclude: true }
    ]);
    assert.equal(idx, 50);
    assert.equal(calculateSimilarityIndex([{ wordCount: 5, aiProbability: null, exclude: true }]), 0);
  });
});
