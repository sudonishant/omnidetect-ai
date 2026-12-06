import pdf from 'pdf-parse';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import mammoth from 'mammoth';

/**
 * Groups pdfjs text items on a single page into paragraph blocks with PDF bounding boxes.
 * PDF coordinates share the same bottom-left origin used by pdf-lib.
 * @param {Array} items - TextContent items from pdfjs
 * @param {number} pageNumber - 1-based page number
 * @returns {Array<{text: string, pageNumber: number, bbox: {x0: number, y0: number, x1: number, y1: number}}>}
 */
export function groupPdfItemsToBlocks(items, pageNumber) {
  const positioned = [];
  for (const item of items || []) {
    if (!item || typeof item.str !== 'string') continue;
    const text = item.str;
    if (!text.trim()) continue;
    const transform = item.transform || [1, 0, 0, 12, 0, 0];
    const x0 = Number(transform[4]) || 0;
    const y0 = Number(transform[5]) || 0;
    const height = Math.abs(item.height || transform[3] || 12) || 12;
    const width = Math.max(0, Number(item.width) || text.length * height * 0.45);
    positioned.push({
      str: text,
      x0,
      y0,
      x1: x0 + width,
      y1: y0 + height,
      height
    });
  }

  if (positioned.length === 0) return [];

  // Sort top-to-bottom (higher y first in PDF space), then left-to-right
  positioned.sort((a, b) => {
    const yTol = Math.max(3, Math.min(a.height, b.height) * 0.5);
    if (Math.abs(b.y0 - a.y0) > yTol) return b.y0 - a.y0;
    return a.x0 - b.x0;
  });

  // Merge items onto visual lines
  const lines = [];
  for (const item of positioned) {
    const prev = lines[lines.length - 1];
    const yTol = Math.max(4, item.height * 0.6);
    if (prev && Math.abs(prev.y0 - item.y0) <= yTol) {
      prev.items.push(item);
      prev.x0 = Math.min(prev.x0, item.x0);
      prev.y0 = Math.min(prev.y0, item.y0);
      prev.x1 = Math.max(prev.x1, item.x1);
      prev.y1 = Math.max(prev.y1, item.y1);
      prev.height = Math.max(prev.height, item.height);
    } else {
      lines.push({
        items: [item],
        x0: item.x0,
        y0: item.y0,
        x1: item.x1,
        y1: item.y1,
        height: item.height
      });
    }
  }

  // Group adjacent lines into paragraph blocks using vertical baseline gaps
  const blocks = [];
  let current = null;

  for (const line of lines) {
    line.items.sort((a, b) => a.x0 - b.x0);
    const lineText = line.items.map(i => i.str).join(' ').replace(/\s+/g, ' ').trim();
    if (!lineText) continue;

    if (!current) {
      current = {
        lines: [lineText],
        pageNumber,
        lastY0: line.y0,
        lineHeight: line.height,
        bbox: { x0: line.x0, y0: line.y0, x1: line.x1, y1: line.y1 }
      };
      continue;
    }

    const gap = current.lastY0 - line.y0;
    const maxParagraphGap = Math.max(current.lineHeight, line.height) * 1.85;

    if (gap >= 0 && gap <= maxParagraphGap) {
      current.lines.push(lineText);
      current.lastY0 = line.y0;
      current.lineHeight = Math.max(current.lineHeight, line.height);
      current.bbox.x0 = Math.min(current.bbox.x0, line.x0);
      current.bbox.y0 = Math.min(current.bbox.y0, line.y0);
      current.bbox.x1 = Math.max(current.bbox.x1, line.x1);
      current.bbox.y1 = Math.max(current.bbox.y1, line.y1);
    } else {
      blocks.push({
        text: current.lines.join('\n'),
        pageNumber: current.pageNumber,
        bbox: { ...current.bbox }
      });
      current = {
        lines: [lineText],
        pageNumber,
        lastY0: line.y0,
        lineHeight: line.height,
        bbox: { x0: line.x0, y0: line.y0, x1: line.x1, y1: line.y1 }
      };
    }
  }

  if (current) {
    blocks.push({
      text: current.lines.join('\n'),
      pageNumber: current.pageNumber,
      bbox: { ...current.bbox }
    });
  }

  return blocks;
}

async function extractPdfWithLayout(buffer) {
  const data = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const loadingTask = pdfjsLib.getDocument({
    data: data.slice(),
    useSystemFonts: true,
    disableFontFace: true,
    verbosity: 0
  });
  const doc = await loadingTask.promise;
  try {
    const pdfBlocks = [];
    for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
      const page = await doc.getPage(pageNum);
      const content = await page.getTextContent();
      pdfBlocks.push(...groupPdfItemsToBlocks(content.items, pageNum));
    }
    const text = pdfBlocks.map(b => b.text).join('\n\n');
    return { text, pdfBlocks };
  } finally {
    if (typeof doc?.destroy === 'function') {
      await doc.destroy();
    } else if (typeof loadingTask?.destroy === 'function') {
      await loadingTask.destroy();
    }
  }
}

/**
 * Extracts text (and PDF block bounding boxes when available) from a document buffer.
 * @param {Buffer} buffer
 * @param {string} mimetype
 * @param {string} [originalName='']
 * @returns {Promise<{text: string, isPdf: boolean, pdfBlocks: Array|null}>}
 */
export async function extractDocumentFromBuffer(buffer, mimetype = '', originalName = '') {
  const lowerName = String(originalName || '').toLowerCase();

  if (mimetype === 'application/pdf' || lowerName.endsWith('.pdf')) {
    try {
      const { text, pdfBlocks } = await extractPdfWithLayout(buffer);
      if (text.trim().length > 0) {
        return { text, isPdf: true, pdfBlocks };
      }
    } catch (err) {
      console.warn('[DocumentParser] pdfjs layout extraction failed, falling back to pdf-parse:', err.message);
    }
    const data = await pdf(buffer);
    return { text: data.text || '', isPdf: true, pdfBlocks: null };
  }

  if (
    mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    lowerName.endsWith('.docx')
  ) {
    const result = await mammoth.extractRawText({ buffer });
    return { text: result.value || '', isPdf: false, pdfBlocks: null };
  }

  if (mimetype === 'application/msword' || lowerName.endsWith('.doc')) {
    const err = new Error('Legacy .doc format is not supported. Please convert the file to .docx, PDF, or plain text.');
    err.statusCode = 400;
    throw err;
  }

  if (
    mimetype.startsWith('text/') ||
    mimetype === 'application/json' ||
    lowerName.endsWith('.txt') ||
    lowerName.endsWith('.md') ||
    lowerName.endsWith('.json')
  ) {
    return { text: buffer.toString('utf-8'), isPdf: false, pdfBlocks: null };
  }

  const err = new Error(`Unsupported document type: ${mimetype || 'unknown'}`);
  err.statusCode = 400;
  throw err;
}

/**
 * Extracts plain text from document buffers based on mimetype.
 * @param {Buffer} buffer - File buffer
 * @param {string} mimetype - File mimetype
 * @param {string} [originalName=''] - Optional filename fallback
 * @returns {Promise<string>} - Extracted text
 */
export async function extractTextFromBuffer(buffer, mimetype, originalName = '') {
  const { text } = await extractDocumentFromBuffer(buffer, mimetype, originalName);
  return text;
}
