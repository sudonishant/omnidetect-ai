/**
 * documentParser.js — Client-side document text & PDF layout extractor.
 * Extracts text (and PDF block bounding boxes for annotation) directly in the browser.
 */

import * as pdfjsLib from 'pdfjs-dist';
import mammoth from 'mammoth';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.mjs', import.meta.url).href;

/**
 * Groups pdfjs text items on a single page into paragraph blocks with PDF bounding boxes.
 */
function groupPdfItemsToBlocks(items, pageNumber) {
  const positioned = [];
  for (const item of items || []) {
    if (!item || typeof item.str !== 'string' || !item.str.trim()) continue;
    const transform = item.transform || [1, 0, 0, 12, 0, 0];
    const x0 = Number(transform[4]) || 0;
    const y0 = Number(transform[5]) || 0;
    const height = Math.abs(item.height || transform[3] || 12) || 12;
    const width = Math.max(0, Number(item.width) || item.str.length * height * 0.45);
    positioned.push({
      str: item.str,
      x0,
      y0,
      x1: x0 + width,
      y1: y0 + height,
      height
    });
  }

  if (positioned.length === 0) return [];

  positioned.sort((a, b) => {
    const yTol = Math.max(3, Math.min(a.height, b.height) * 0.5);
    if (Math.abs(b.y0 - a.y0) > yTol) return b.y0 - a.y0;
    return a.x0 - b.x0;
  });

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

/**
 * Extracts plain text (and PDF block coordinates when scanning a PDF) from a browser File.
 * @param {File} file
 * @returns {Promise<{text: string, isPdf: boolean, pdfBlocks: Array|null}>}
 */
export async function extractTextFromFile(file) {
  const mime = file.type || '';
  const name = (file.name || '').toLowerCase();

  if (mime === 'application/pdf' || name.endsWith('.pdf')) {
    const arrayBuffer = await file.arrayBuffer();
    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) });
    const pdf = await loadingTask.promise;
    try {
      const pdfBlocks = [];
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        pdfBlocks.push(...groupPdfItemsToBlocks(content.items, i));
      }
      const text = pdfBlocks.map(b => b.text).join('\n\n');
      return { text, isPdf: true, pdfBlocks };
    } finally {
      if (typeof pdf?.destroy === 'function') {
        await pdf.destroy();
      } else if (typeof loadingTask?.destroy === 'function') {
        await loadingTask.destroy();
      }
    }
  }

  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || name.endsWith('.docx')) {
    const arrayBuffer = await file.arrayBuffer();
    const result = await mammoth.extractRawText({ arrayBuffer });
    return { text: result.value || '', isPdf: false, pdfBlocks: null };
  }

  if (mime === 'application/msword' || name.endsWith('.doc')) {
    throw new Error('Legacy .doc format is not supported. Please convert the file to .docx, PDF, or plain text.');
  }

  const text = await file.text();
  return { text, isPdf: false, pdfBlocks: null };
}
