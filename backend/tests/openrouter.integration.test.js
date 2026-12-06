import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const shouldRun =
  process.env.RUN_INTEGRATION_TESTS === 'true' &&
  Boolean(process.env.OPENROUTER_API_KEY);

describe('OpenRouter live integration (env-gated)', { skip: !shouldRun }, () => {
  it('returns an audit summary from OpenRouter API', async () => {
    const { auditTextWithAI } = await import('../services/openRouterService.js');
    const summary = await auditTextWithAI(
      'Furthermore, in conclusion, this revolutionary framework represents a pivotal testament to seamless synergy.',
      { aiProbability: 88, metrics: { wordsCount: 15, avgWordLength: 7.4, burstiness: 2.1, perplexity: 3.1 } },
      false
    );
    assert.equal(typeof summary, 'string');
    assert.ok(summary.length > 20);
  });
});
