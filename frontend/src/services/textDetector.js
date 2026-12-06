// AI-typical transitions and overused linguistic markers (single words & multi-word phrases)
const TRANSITION_MARKERS = [
  'furthermore', 'moreover', 'additionally', 'consequently', 'therefore',
  'in summary', 'in conclusion', 'notably', 'foster', 'delve', 'testament',
  'tapestry', 'meticulously', 'revolutionize', 'crucial', 'essential', 'showcase'
];

const TRANSITION_REGEXES = TRANSITION_MARKERS.map(
  marker => new RegExp(`\\b${marker.replace(/\s+/g, '\\s+')}\\b`, 'gi')
);

// First-person pronoun list (highly typical of human writing, rare in raw AI text)
const HUMAN_PRONOUNS = ['i', 'me', 'my', 'myself', 'we', 'our', 'us', 'ourselves'];

/**
 * Calculates transition marker density (supports both single words and multi-word phrases like "in summary").
 */
function calculateTransitionDensity(text, wordCount) {
  if (!text || wordCount === 0) return 0;
  let count = 0;
  for (const regex of TRANSITION_REGEXES) {
    regex.lastIndex = 0;
    const matches = text.match(regex);
    if (matches) count += matches.length;
  }
  return count / wordCount;
}

/**
 * Calculates human pronoun density (first-person pronouns).
 */
function calculatePronounDensity(words) {
  if (words.length === 0) return 0;
  let count = 0;
  for (const w of words) {
    if (HUMAN_PRONOUNS.includes(w)) count++;
  }
  return count / words.length;
}

/**
 * Calculates passive voice patterns (e.g., "is created", "was developed").
 */
function calculatePassiveVoiceIndex(text) {
  const passiveRegex = /\b(is|am|are|was|were|be|been|being)\b\s+\b([a-z]+ed|written|taken|seen|done|given|chosen|known|made|built|run|kept|held|spent)\b/gi;
  const matches = text.match(passiveRegex) || [];
  const wordsCount = text.split(/\s+/).filter(Boolean).length;
  return wordsCount > 0 ? matches.length / wordsCount : 0;
}

/**
 * Computes conditional character bigram entropy.
 */
function calculateBigramEntropy(text) {
  const cleanText = text.toLowerCase().replace(/[^a-z\s]/g, '');
  if (cleanText.length < 50) return 4.0;

  const charCounts = {};
  const bigramCounts = {};

  for (let i = 0; i < cleanText.length - 1; i++) {
    const char1 = cleanText[i];
    const char2 = cleanText[i + 1];
    const bigram = char1 + char2;

    charCounts[char1] = (charCounts[char1] || 0) + 1;
    bigramCounts[bigram] = (bigramCounts[bigram] || 0) + 1;
  }

  let entropy = 0;
  for (const bigram of Object.keys(bigramCounts)) {
    const char1 = bigram[0];
    const countBigram = bigramCounts[bigram];
    const countChar1 = charCounts[char1];

    const pConditional = countBigram / countChar1;
    const pJoint = countBigram / (cleanText.length - 1);

    entropy -= pJoint * Math.log2(pConditional);
  }

  return entropy;
}

/**
 * Calculates sentence length variation (Burstiness CV).
 * Human coefficient of variation is typically >0.4; AI is more uniform (<0.25).
 */
function calculateBurstinessCV(text) {
  const sentences = text
    .split(/[.!?]+/)
    .map(s => s.trim())
    .filter(s => s.length > 0);

  if (sentences.length <= 1) {
    return { cv: 0, sd: 0, mean: 0, count: sentences.length };
  }

  const wordCounts = sentences.map(s => s.split(/\s+/).filter(Boolean).length);
  const mean = wordCounts.reduce((a, b) => a + b, 0) / wordCounts.length;

  const squaredDifferencesSum = wordCounts.reduce((sum, count) => {
    return sum + Math.pow(count - mean, 2);
  }, 0);

  const sd = Math.sqrt(squaredDifferencesSum / wordCounts.length);
  const cv = mean > 0 ? sd / mean : 0;

  return { cv, sd, mean, count: sentences.length };
}

/**
 * Computes Lexical Richness (Type-Token Ratio - TTR).
 */
function calculateLexicalRichness(words) {
  if (words.length === 0) return 0;
  const uniqueWords = new Set(words);
  return uniqueWords.size / words.length;
}

/**
 * Calculates word length distribution entropy.
 */
function calculateWordLengthEntropy(words) {
  if (words.length === 0) return 0;
  const freqs = {};
  for (const w of words) {
    const len = w.length;
    freqs[len] = (freqs[len] || 0) + 1;
  }

  let entropy = 0;
  for (const count of Object.values(freqs)) {
    const p = count / words.length;
    entropy -= p * Math.log2(p);
  }

  return entropy;
}

/**
 * Flags AI-typical keywords and phrases.
 */
function flagAiKeywords(text) {
  const matches = [];
  let scoreContribution = 0;

  const AI_KEYWORDS = {
    'delve': 'RLHF instruction alignment overused verb.',
    'testament': 'Summary essay cliché overused noun.',
    'tapestry': 'Generative text metaphorical cliché.',
    'furthermore': 'Paragraph logical connector.',
    'moreover': 'Paragraph logical connector.',
    'in conclusion': 'Formulaic transition ending.',
    'in summary': 'Formulaic summary connector.',
    'meticulously': 'Task completion descriptor adverb.',
    'revolutionize': 'Product description buzzword.',
    'beacon': 'Metaphorical summary cliché.',
    'foster': 'Collaborative instruction prompt overused verb.'
  };

  for (const [keyword, explanation] of Object.entries(AI_KEYWORDS)) {
    const matchRegex = new RegExp(`\\b(${keyword.replace(/\s+/g, '\\s+')})\\b`, 'gi');
    let occurrences = 0;
    while (matchRegex.exec(text) !== null) {
      occurrences++;
    }

    if (occurrences > 0) {
      const weight = keyword === 'delve' || keyword === 'tapestry' ? 2.0 : 1.0;
      matches.push({ keyword, occurrences, explanation, weight });
      scoreContribution += weight * occurrences;
    }
  }

  return { matches, scoreContribution };
}

/**
 * Main local text AI detector logic without external APIs.
 */
export function analyzeTextLocally(text) {
  if (!text || text.trim().length < 15) {
    return {
      aiProbability: 0,
      confidence: 0,
      metrics: {
        wordsCount: text ? text.trim().split(/\s+/).filter(Boolean).length : 0,
        charsCount: text ? text.trim().length : 0,
        avgWordLength: 0,
        burstiness: 0
      },
      flaggedWords: [],
      verdict: 'Too short to analyze'
    };
  }

  const cleanText = text.trim();
  const words = cleanText
    .toLowerCase()
    .replace(/[^\w\s]/g, '')
    .split(/\s+/)
    .filter(w => w.length > 0);

  const wordCount = words.length;
  const avgWordLength = wordCount > 0
    ? Math.round((words.reduce((sum, w) => sum + w.length, 0) / wordCount) * 100) / 100
    : 0;

  const charEntropy = calculateBigramEntropy(cleanText);
  const burstiness = calculateBurstinessCV(cleanText);
  const richness = calculateLexicalRichness(words);
  const { matches, scoreContribution } = flagAiKeywords(cleanText);

  const transDensity = calculateTransitionDensity(cleanText, wordCount);
  const pronounDensity = calculatePronounDensity(words);
  const passiveVoiceIndex = calculatePassiveVoiceIndex(cleanText);
  const wordLengthEntropy = calculateWordLengthEntropy(words);

  const perplexityScore = Math.max(0, Math.min(100, (3.8 - charEntropy) * 165));
  const burstinessScore = Math.max(0, Math.min(100, (0.50 - burstiness.cv) * 220));
  const pronounScore = Math.max(0, Math.min(100, (0.02 - pronounDensity) * 5000));
  const transitionScore = Math.max(0, Math.min(100, (transDensity - 0.01) * 3500));
  const passiveScore = Math.max(0, Math.min(100, passiveVoiceIndex * 1500));
  const wordLengthScore = Math.max(0, Math.min(100, (3.2 - wordLengthEntropy) * 250));
  const keywordScore = Math.min(100, (scoreContribution / (wordCount || 1)) * 800);

  // Weighted combination:
  // Perplexity (20%), Burstiness CV (20%), Pronouns (15%), Transitions (15%), Word Length (15%), Passive Tense (10%), Buzzwords (5%)
  let aiProbability =
    (perplexityScore * 0.20) +
    (burstinessScore * 0.20) +
    (pronounScore * 0.15) +
    (transitionScore * 0.15) +
    (wordLengthScore * 0.15) +
    (passiveScore * 0.10) +
    (keywordScore * 0.05);

  // Calibration damping for short content
  if (wordCount < 60) {
    aiProbability = (aiProbability * 0.70) + 15;
  }

  aiProbability = Math.round(Math.max(1, Math.min(99, aiProbability)));

  let verdict = 'Likely Human';
  if (aiProbability > 72) {
    verdict = 'Likely AI-Generated';
  } else if (aiProbability > 42) {
    verdict = 'Mixed / Suspect';
  }

  const confidence = Math.round(Math.min(98, Math.max(30, 25 + Math.log(wordCount + 1) * 13)));

  return {
    aiProbability,
    confidence,
    metrics: {
      perplexity: Math.round(charEntropy * 100) / 100,
      burstiness: Math.round(burstiness.sd * 100) / 100,
      burstinessCv: Math.round(burstiness.cv * 100) / 100,
      lexicalRichness: Math.round(richness * 100),
      pronounDensity: Math.round(pronounDensity * 1000) / 10,
      transDensity: Math.round(transDensity * 1000) / 10,
      passiveVoice: Math.round(passiveVoiceIndex * 1000) / 10,
      wordLengthEntropy: Math.round(wordLengthEntropy * 100) / 100,
      avgWordLength,
      sentencesCount: burstiness.count,
      wordsCount: wordCount,
      charsCount: cleanText.length
    },
    flaggedWords: matches,
    verdict
  };
}

/**
 * Calls the GPTZero API with the provided text and a request timeout.
 */
export async function analyzeWithGptZero(text, apiKey) {
  if (!apiKey) {
    throw new Error('GPTZero API key not provided');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch('https://api.gptzero.me/v2/predict/text', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({ document: text }),
      signal: controller.signal
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`GPTZero API Error (${response.status}): ${errText}`);
    }

    const data = await response.json();

    const probabilities = data.documents?.[0] || {};
    const aiProbability = Math.round((probabilities.completely_generated_prob || 0) * 100);

    let verdict = 'Likely Human';
    if (aiProbability > 72) {
      verdict = 'Likely AI-Generated';
    } else if (aiProbability > 42) {
      verdict = 'Mixed / Suspect';
    }

    return {
      aiProbability,
      confidence: Math.round((probabilities.confidence || 0.9) * 100),
      metrics: {
        sentencesCount: probabilities.num_sentences || 0,
        wordsCount: text.split(/\s+/).filter(Boolean).length,
        averagePerplexity: Math.round((probabilities.average_generated_prob || 0) * 100),
        burstiness: Math.round((probabilities.burstiness || 0) * 100) / 100
      },
      verdict,
      rawGptZero: data
    };
  } finally {
    clearTimeout(timeout);
  }
}
