/**
 * AI Inference Engine — ML-powered text classification.
 * Primary: Hugging Face Inference API (free, no key).
 * Fallback: OpenRouter API (already configured with encrypted keys).
 * Ultra-fast fallback: Local heuristic engine.
 */
import { analyzeTextLocally } from './textDetector.js';
import { getKeys } from './keyManager.js';

const HF_API_BASE = 'https://api-inference.huggingface.co/models';

const MODELS = {
  standard: 'Hello-SimpleAI/chatgpt-detector-roberta',
  pro: 'openai-community/roberta-large-openai-detector'
};

// Track HF API availability — skip all blocks if first call fails
let hfAvailable = null; // null = unknown, true/false = tested

/**
 * Quick connectivity test for Hugging Face API (3s timeout).
 * @returns {Promise<boolean>}
 */
async function testHfConnectivity() {
  if (hfAvailable !== null) return hfAvailable;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const resp = await fetch(`${HF_API_BASE}/${MODELS.standard}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: 'test' }),
      signal: controller.signal
    });
    clearTimeout(timeout);
    hfAvailable = resp.status !== 0;
    console.log(`[AI Inference] HF API connectivity: ${hfAvailable ? 'OK' : 'FAILED'} (status ${resp.status})`);
    return hfAvailable;
  } catch (err) {
    hfAvailable = false;
    console.warn(`[AI Inference] HF API unreachable: ${err.message}. Using local fallback.`);
    return false;
  }
}

// Reset HF availability check every 10 minutes
setInterval(() => { hfAvailable = null; }, 10 * 60 * 1000);

/**
 * Classify a single text block via Hugging Face API.
 * @param {string} text
 * @param {boolean} [proMode=false]
 * @returns {Promise<{aiProbability: number|null, source: string, model: string}>}
 */
export async function classifySingleBlock(text, proMode = false) {
  const modelName = proMode ? MODELS.pro : MODELS.standard;
  const url = `${HF_API_BASE}/${modelName}`;

  const truncatedText = text.split(/\s+/).slice(0, 500).join(' ');

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: truncatedText }),
      signal: controller.signal
    });

    clearTimeout(timeout);

    if (response.status === 503) {
      // Model loading — don't wait, just return null
      console.log(`[AI Inference] Model loading, skipping block...`);
      return { aiProbability: null, source: 'hf_loading', model: modelName.split('/').pop() };
    }

    if (!response.ok) {
      return { aiProbability: null, source: 'hf_error', model: modelName.split('/').pop() };
    }

    const data = await response.json();
    const predictions = Array.isArray(data[0]) ? data[0] : data;

    let aiProb = null;

    if (proMode) {
      const fakeEntry = predictions.find(p => p.label === 'LABEL_0' || p.label?.toLowerCase() === 'fake');
      const realEntry = predictions.find(p => p.label === 'LABEL_1' || p.label?.toLowerCase() === 'real');
      if (fakeEntry) aiProb = Math.round(fakeEntry.score * 10000) / 100;
      else if (realEntry) aiProb = Math.round((1 - realEntry.score) * 10000) / 100;
    } else {
      const aiEntry = predictions.find(p => p.label === 'LABEL_1' || p.label?.toLowerCase() === 'chatgpt');
      const humanEntry = predictions.find(p => p.label === 'LABEL_0' || p.label?.toLowerCase() === 'human');
      if (aiEntry) aiProb = Math.round(aiEntry.score * 10000) / 100;
      else if (humanEntry) aiProb = Math.round((1 - humanEntry.score) * 10000) / 100;
    }

    return {
      aiProbability: aiProb,
      source: 'huggingface',
      model: modelName.split('/').pop()
    };

  } catch (err) {
    if (err.name === 'AbortError') {
      console.warn(`[AI Inference] HF request timed out`);
    } else {
      console.warn(`[AI Inference] HF error: ${err.message}`);
    }
    return { aiProbability: null, source: 'hf_unavailable', model: modelName.split('/').pop() };
  }
}

/**
 * Use local heuristic engine to score a single block.
 * @param {string} text
 * @returns {{aiProbability: number, source: string, model: string}}
 */
function classifyBlockLocally(text) {
  const result = analyzeTextLocally(text);
  return {
    aiProbability: result.aiProbability || 0,
    source: 'local_heuristic',
    model: 'OmniDetect-7metric'
  };
}


/**
 * Classify a single text block using OpenRouter LLM failover.
 * Prompts the model to return a structured JSON with probability.
 * @param {string} text
 * @param {boolean} [proMode=false]
 * @returns {Promise<{aiProbability: number|null, source: string, model: string}|null>}
 */
async function classifyBlockWithOpenRouter(text, proMode = false) {
  const apiKeys = getKeys();
  if (apiKeys.length === 0) return null;

  const modelToUse = proMode ? 'google/gemini-2.5-pro-exp:free' : 'openrouter/free';
  const prompt = `Analyze the following text block and calculate the probability (0 to 100%) that it was generated by an AI model (like ChatGPT, Claude, Gemini, Llama, etc.).
AI texts are characterized by repetitive transition patterns, standard vocabulary distributions, neutral syntax structures, and generic statements.

Text block to analyze: "${text.replace(/"/g, '\\"')}"

Respond with ONLY a valid raw JSON object. Do not include markdown code block formatting (no \`\`\`json). The JSON must have exactly these keys:
{
  "aiProbability": number,
  "reason": "short explanation of detection signals found"
}`;

  for (let i = 0; i < apiKeys.length; i++) {
    const apiKey = apiKeys[i];
    try {
      console.log(`[AI Inference failover] Trying OpenRouter block classifier with key index ${i}...`);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);

      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'http://localhost:5173',
          'X-Title': 'OmniDetect AI'
        },
        body: JSON.stringify({
          model: modelToUse,
          messages: [{ role: 'user', content: prompt }],
          response_format: { type: 'json_object' }
        }),
        signal: controller.signal
      });
      clearTimeout(timeout);

      if (!response.ok) continue;

      const data = await response.json();
      const content = data.choices?.[0]?.message?.content?.trim();
      if (!content) continue;

      const parsed = JSON.parse(content);
      return {
        aiProbability: typeof parsed.aiProbability === 'number' ? parsed.aiProbability : null,
        source: `openrouter_ai (${parsed.reason || 'linguistic audit'})`,
        model: modelToUse.split('/').pop()
      };
    } catch (err) {
      console.warn(`[AI Inference failover] OpenRouter failed for key index ${i}:`, err.message);
    }
  }
  return null;
}

/**
 * Classify an array of text blocks with smart fallback and optional fast check.
 * Flow: If fastCheck, use local heuristics immediately. Else test HF → batch HF → fallback to OpenRouter → fallback to local.
 * @param {Array} blocks
 * @param {boolean} [proMode=false]
 * @param {boolean|Function} [fastCheck=false]
 * @param {Function|null} [onProgress=null]
 * @returns {Promise<Array>}
 */
export async function classifyBlocks(blocks, proMode = false, fastCheck = false, onProgress = null) {
  const result = blocks.map(block => ({ ...block }));

  // Gracefully handle if onProgress is passed as 3rd parameter
  let isFast = fastCheck;
  let progressCallback = onProgress;
  if (typeof fastCheck === 'function') {
    progressCallback = fastCheck;
    isFast = false;
  }

  // Mark excluded blocks
  const processable = [];
  result.forEach((block, idx) => {
    if (!block.exclude) {
      processable.push(idx);
    } else {
      block.aiProbability = null;
      block.source = 'excluded';
      block.model = null;
    }
  });

  const total = processable.length;
  console.log(`[AI Inference] Processing ${total} blocks (${blocks.length - total} excluded)...`);
  if (total === 0) return result;

  // ── Fast Check (Instant Local Heuristic) ──
  if (isFast) {
    console.log(`[AI Inference] Fast Check Mode: Bypassing remote API calls.`);
    let processed = 0;
    for (const idx of processable) {
      const local = classifyBlockLocally(result[idx].text);
      result[idx].aiProbability = local.aiProbability;
      result[idx].source = local.source;
      result[idx].model = local.model;
      processed++;
      if (progressCallback) {
        progressCallback({
          current: processed,
          total,
          stage: 'inference',
          percent: Math.round((processed / total) * 100)
        });
      }
    }
    console.log(`[AI Inference] Fast Check completed.`);
    return result;
  }

  // Step 1: Quick HF connectivity test (3 seconds max)
  if (onProgress) onProgress({ current: 0, total, stage: 'inference', percent: 0 });
  const canUseHf = await testHfConnectivity();

  if (canUseHf) {
    // ═══ HF AVAILABLE: Batch process via Hugging Face ═══
    console.log(`[AI Inference] Using Hugging Face API for ${total} blocks...`);
    const BATCH_SIZE = 5;
    let processed = 0;

    for (let i = 0; i < processable.length; i += BATCH_SIZE) {
      const batch = processable.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(idx => classifySingleBlock(result[idx].text, proMode))
      );

      // Resolve results
      for (let j = 0; j < batch.length; j++) {
        const idx = batch[j];
        const res = batchResults[j];
        
        if (res.aiProbability === null) {
          // HF failed for this block -> Try OpenRouter failover first
          const orRes = await classifyBlockWithOpenRouter(result[idx].text, proMode);
          if (orRes) {
            result[idx].aiProbability = orRes.aiProbability;
            result[idx].source = orRes.source;
            result[idx].model = orRes.model;
          } else {
            // Both HF and OpenRouter failed -> Local Heuristic
            const local = classifyBlockLocally(result[idx].text);
            result[idx].aiProbability = local.aiProbability;
            result[idx].source = local.source;
            result[idx].model = local.model;
          }
        } else {
          result[idx].aiProbability = res.aiProbability;
          result[idx].source = res.source;
          result[idx].model = res.model;
        }
      }

      processed += batch.length;
      if (onProgress) {
        onProgress({ current: processed, total, stage: 'inference', percent: Math.round((processed / total) * 100) });
      }

      if (i + BATCH_SIZE < processable.length) {
        await new Promise(r => setTimeout(r, 200));
      }
    }
  } else {
    // ═══ HF UNAVAILABLE: Try OpenRouter Failover (Direct AI Model) ═══
    const orKeys = getKeys();
    if (orKeys.length > 0) {
      console.log(`[AI Inference] HF down — Using OpenRouter AI models for direct detection...`);
      let processed = 0;
      for (const idx of processable) {
        const orRes = await classifyBlockWithOpenRouter(result[idx].text, proMode);
        if (orRes) {
          result[idx].aiProbability = orRes.aiProbability;
          result[idx].source = orRes.source;
          result[idx].model = orRes.model;
        } else {
          // OpenRouter also failed -> Local Heuristic
          const local = classifyBlockLocally(result[idx].text);
          result[idx].aiProbability = local.aiProbability;
          result[idx].source = local.source;
          result[idx].model = local.model;
        }
        processed++;
        if (onProgress) {
          onProgress({ current: processed, total, stage: 'inference', percent: Math.round((processed / total) * 100) });
        }
      }
    } else {
      // No OR keys and HF is down -> Local Heuristic
      console.log(`[AI Inference] HF & OpenRouter both unavailable — using local heuristic fallback...`);
      let processed = 0;
      for (const idx of processable) {
        const local = classifyBlockLocally(result[idx].text);
        result[idx].aiProbability = local.aiProbability;
        result[idx].source = local.source;
        result[idx].model = local.model;
        processed++;
        if (onProgress && processed % 5 === 0) {
          onProgress({ current: processed, total, stage: 'inference', percent: Math.round((processed / total) * 100) });
        }
      }
      if (onProgress) onProgress({ current: total, total, stage: 'inference', percent: 100 });
    }
  }

  console.log(`[AI Inference] Completed classification of ${total} blocks.`);
  return result;
}

/**
 * Calculate the overall AI Similarity Index (weighted average by word count).
 * @param {Array} scoredBlocks
 * @returns {number} 0-100
 */
export function calculateSimilarityIndex(scoredBlocks) {
  let weightedSum = 0;
  let totalWeight = 0;

  for (const block of scoredBlocks) {
    if (block.exclude || block.aiProbability === null || block.aiProbability === undefined) continue;
    const weight = block.wordCount || 1;
    weightedSum += block.aiProbability * weight;
    totalWeight += weight;
  }

  if (totalWeight === 0) return 0;
  return Math.round((weightedSum / totalWeight) * 100) / 100;
}
