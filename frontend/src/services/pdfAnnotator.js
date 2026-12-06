/**
 * PDF Annotator — Draws color-coded highlight rectangles on flagged text blocks.
 * Uses pdf-lib for pure JavaScript PDF manipulation.
 */
import { PDFDocument, rgb } from 'pdf-lib';

/**
 * Get the highlight color and opacity based on AI probability.
 * @param {number} probability - AI probability (0-100)
 * @returns {{ color: object, opacity: number, label: string }}
 */
export function getHighlightColor(probability) {
  if (probability > 90) {
    return { color: rgb(0, 1, 1), opacity: 0.3, label: 'cyan' };       // Cyan — very high
  }
  if (probability > 70) {
    return { color: rgb(1, 0.65, 0), opacity: 0.25, label: 'orange' }; // Orange — high
  }
  return { color: rgb(1, 1, 0), opacity: 0.2, label: 'yellow' };       // Yellow — moderate
}

/**
 * Create a highlighted version of the uploaded PDF with colored rectangles
 * drawn over flagged text blocks containing PDF bounding boxes.
 * @param {Buffer|Uint8Array|ArrayBuffer} originalPdfBuffer
 * @param {Array} scoredBlocks
 * @param {object} [options={}]
 * @returns {Promise<Uint8Array>}
 */
export async function createHighlightedPdf(originalPdfBuffer, scoredBlocks, options = {}) {
  const { threshold = 50 } = options;

  const pdfDoc = await PDFDocument.load(originalPdfBuffer, {
    ignoreEncryption: true
  });

  const pages = pdfDoc.getPages();
  let highlightsDrawn = 0;

  for (const block of scoredBlocks || []) {
    if (block.exclude) continue;
    if (block.aiProbability === null || block.aiProbability === undefined) continue;
    if (block.aiProbability < threshold) continue;

    const boxes = Array.isArray(block.bboxes) && block.bboxes.length > 0
      ? block.bboxes
      : (block.bbox ? [block.bbox] : []);

    if (boxes.length === 0) continue;

    const pageIndex = (block.pageNumber || 1) - 1;
    if (pageIndex < 0 || pageIndex >= pages.length) continue;

    const page = pages[pageIndex];
    const { width: pageW, height: pageH } = page.getSize();
    const { color, opacity } = getHighlightColor(block.aiProbability);

    for (const bbox of boxes) {
      if (
        bbox.x0 === undefined || bbox.y0 === undefined ||
        bbox.x1 === undefined || bbox.y1 === undefined
      ) {
        continue;
      }

      const pad = 2;
      const x = Math.max(0, bbox.x0 - pad);
      const y = Math.max(0, bbox.y0 - pad);
      const width = Math.min(pageW - x, (bbox.x1 - bbox.x0) + pad * 2);
      const height = Math.min(pageH - y, (bbox.y1 - bbox.y0) + pad * 2);

      if (width <= 0 || height <= 0) continue;

      page.drawRectangle({
        x,
        y,
        width,
        height,
        color,
        opacity,
        borderWidth: 0
      });
      highlightsDrawn++;
    }
  }

  console.log(`[PDFAnnotator] Drew ${highlightsDrawn} highlight(s) across ${pages.length} page(s).`);
  return await pdfDoc.save();
}
