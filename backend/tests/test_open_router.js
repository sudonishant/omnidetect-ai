import { saveKey, getKeys } from '../services/keyManager.js';
import { auditImageWithAI } from '../services/openRouterService.js';

async function testRotation() {
  console.log('--- TESTING AUTOMATIC API KEY ROTATION & FALLBACKS ---');
  
  const keysList = (process.env.OPENROUTER_API_KEY || '')
    .split(/[\n,\s;]+/)
    .map(key => key.trim())
    .filter(Boolean);
  if (!keysList.length) {
    console.log('SKIPPED: set OPENROUTER_API_KEY to run this opt-in integration test.');
    return;
  }

  saveKey(keysList);
  console.log(`✔ Stored ${getKeys().length} provider key(s); values are not logged.`);

  const mockMetrics = {
    aiProbability: 99,
    imageInfo: { isScreenshot: false, width: 1024, height: 1024, format: 'jpeg' },
    ela: { elaMetrics: { averagePixelDiff: 8.5, noiseSd: 4.2 } },
    frequencyAnalysis: { spikes: 120 },
    geometryCheck: { boundarySharpnessScore: 65, doubleCompressionRatio: 0.85, medianBlurRatio: 0.25 }
  };

  console.log('Sending an opt-in provider request using environment-configured keys.');
  const explanation = await auditImageWithAI(mockMetrics);
  console.log('\nFinal AI Auditor Response:');
  console.log('=======================');
  console.log(explanation);
  console.log('=======================');
}

testRotation();
