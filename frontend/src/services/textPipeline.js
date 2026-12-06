/**
 * Text Pipeline — Structured block extraction with academic exclusion filters.
 * Splits raw text into paragraph blocks (or consumes pre-extracted PDF layout blocks)
 * and applies iThenticate-style exclusion filters.
 */

const REFERENCE_HEADERS = [
  'references', 'bibliography', 'works cited', 'sources', 'endnotes',
  'literature cited', 'citations', 'reference list'
];

/**
 * Split text into individual sentences using punctuation boundaries.
 * @param {string} text
 * @returns {string[]}
 */
export function splitIntoSentences(text) {
  if (!text || text.trim().length === 0) return [];
  return text
    .replace(/([.!?])\s+/g, '$1|||SPLIT|||')
    .split('|||SPLIT|||')
    .map(s => s.trim())
    .filter(s => s.length > 0);
}

/**
 * Count words in a text string.
 * @param {string} text
 * @returns {number}
 */
function countWords(text) {
  return text.split(/\s+/).filter(w => w.length > 0).length;
}

/**
 * Check if a block is enclosed in quotation marks.
 * @param {string} text
 * @returns {boolean}
 */
function isQuotedBlock(text) {
  const trimmed = text.trim();
  return (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length > 2) ||
    (trimmed.startsWith('\u201C') && trimmed.endsWith('\u201D') && trimmed.length > 2) ||
    (trimmed.startsWith('\u2018') && trimmed.endsWith('\u2019') && trimmed.length > 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length > 2)
  );
}

/**
 * Check if a raw (line-break preserved) block starts with a bibliography/references header.
 * @param {string} rawBlockText
 * @returns {boolean}
 */
function isReferenceHeader(rawBlockText) {
  const normalizedNewlines = rawBlockText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const firstLine = normalizedNewlines.split('\n')[0].trim().toLowerCase();
  const cleaned = firstLine.replace(/[:.\s]+$/, '');
  return REFERENCE_HEADERS.includes(cleaned);
}

/**
 * Process raw text (or PDF layout blocks with bbox metadata) into structured blocks
 * with academic exclusion filters.
 * @param {string} rawText - The full document text
 * @param {object} [options={}] - Filter options
 * @param {boolean} [options.excludeQuotes=true] - Exclude quoted blocks
 * @param {boolean} [options.excludeReferences=true] - Exclude bibliography sections
 * @param {boolean} [options.excludeShort=true] - Exclude blocks with too few words
 * @param {number} [options.minWordCount=10] - Minimum word count threshold
 * @param {Array|null} [options.pdfBlocks=null] - Optional pre-extracted PDF blocks containing { text, pageNumber, bbox }
 * @returns {{ blocks: Array, totalBlocks: number, excludedBlocks: number, totalWords: number }}
 */
export function processTextIntoBlocks(rawText, options = {}) {
  const {
    excludeQuotes = true,
    excludeReferences = true,
    excludeShort = true,
    minWordCount = 10,
    pdfBlocks = null
  } = options;

  let entries = [];

  if (Array.isArray(pdfBlocks) && pdfBlocks.length > 0) {
    entries = pdfBlocks
      .filter(b => b && typeof b.text === 'string' && b.text.trim().length > 0)
      .map(b => ({
        rawText: b.text.trim(),
        pageNumber: b.pageNumber ?? null,
        bbox: b.bbox ?? null
      }));
  } else {
    if (!rawText || rawText.trim().length === 0) {
      return { blocks: [], totalBlocks: 0, excludedBlocks: 0, totalWords: 0 };
    }

    const canonical = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    let paragraphs = canonical
      .split(/\n\s*\n/)
      .map(block => block.trim())
      .filter(block => block.length > 0);

    // For long single-paragraph text with no blank-line breaks, group every 3 sentences
    if (paragraphs.length <= 1 && canonical.length > 500) {
      const singleBlock = paragraphs[0] || canonical.trim();
      const firstLineRef = isReferenceHeader(singleBlock);
      if (!firstLineRef) {
        paragraphs = splitIntoSentences(canonical)
          .reduce((acc, sentence, idx) => {
            const groupIdx = Math.floor(idx / 3);
            if (!acc[groupIdx]) acc[groupIdx] = [];
            acc[groupIdx].push(sentence);
            return acc;
          }, [])
          .map(group => group.join(' '));
      }
    }

    entries = paragraphs.map(p => ({ rawText: p, pageNumber: null, bbox: null }));
  }

  if (entries.length === 0) {
    return { blocks: [], totalBlocks: 0, excludedBlocks: 0, totalWords: 0 };
  }

  let referencesSectionFound = false;
  let totalWords = 0;
  let excludedCount = 0;

  const blocks = entries.map((entry, index) => {
    // Check reference header BEFORE collapsing newlines so "References\n1. Smith..." matches
    const startsRefSection = isReferenceHeader(entry.rawText);

    const normalizedText = entry.rawText
      .replace(/\s+/g, ' ')
      .trim();

    const wordCount = countWords(normalizedText);
    totalWords += wordCount;

    let exclude = false;
    let excludeReason = null;

    if (excludeReferences && !referencesSectionFound && startsRefSection) {
      referencesSectionFound = true;
      exclude = true;
      excludeReason = 'references';
    } else if (referencesSectionFound && excludeReferences) {
      exclude = true;
      excludeReason = 'references';
    }

    if (!exclude && excludeQuotes && isQuotedBlock(normalizedText)) {
      exclude = true;
      excludeReason = 'quote';
    }

    if (!exclude && excludeShort && wordCount < minWordCount) {
      exclude = true;
      excludeReason = 'too_short';
    }

    if (exclude) excludedCount++;

    const blockObj = {
      text: normalizedText,
      blockIndex: index,
      wordCount,
      exclude,
      excludeReason
    };

    if (entry.pageNumber !== null) blockObj.pageNumber = entry.pageNumber;
    if (entry.bbox !== null) blockObj.bbox = entry.bbox;

    return blockObj;
  });

  return {
    blocks,
    totalBlocks: blocks.length,
    excludedBlocks: excludedCount,
    totalWords
  };
}
