import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { PDFDocument, StandardFonts } from 'pdf-lib';

import { generateReport } from '../services/reportGenerator.js';
import { createHighlightedPdf } from '../services/pdfAnnotator.js';
import { extractDocumentFromBuffer } from '../services/documentParser.js';

function decodeStream(streamObj) {
  const raw = streamObj.contents;
  try {
    return zlib.inflateSync(raw).toString('latin1');
  } catch {
    return Buffer.from(raw).toString('latin1');
  }
}

function getPageStreamText(pdfDoc, pageIndex) {
  const page = pdfDoc.getPage(pageIndex);
  const contents = pdfDoc.context.lookup(page.node.Contents());
  if (contents && typeof contents.asArray === 'function') {
    return contents.asArray().map(ref => decodeStream(pdfDoc.context.lookup(ref))).join('\n');
  }
  return decodeStream(contents);
}

async function makeSamplePdfBuffer() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawText('OmniDetect forensic verification paragraph with enough words for parsing.', {
    x: 50,
    y: 720,
    size: 12,
    font
  });
  page.drawText('Second distinct paragraph positioned further down the sample page.', {
    x: 50,
    y: 620,
    size: 12,
    font
  });
  return Buffer.from(await doc.save());
}

describe('PDF services (reportGenerator, pdfAnnotator, documentParser)', () => {
  it('paints dark background on every generated report page and sanitizes non-WinAnsi glyphs', async () => {
    const blocks = Array.from({ length: 18 }, (_, i) => ({
      blockIndex: i,
      text: `Flagged block #${i + 1} with unicode: “smart quotes” — 🚀 emoji — हिन्दी text — repeating academic phrasing to force multiple PDF pages cleanly.`,
      wordCount: 22,
      exclude: false,
      aiProbability: 85.4,
      model: 'OmniDetect-7metric'
    }));

    const bytes = await generateReport({
      scanId: 'scan_test_unicode_001',
      fileName: 'Test_🚀_Report.pdf',
      aiSimilarityIndex: 85.4,
      verdict: 'Likely AI-Generated',
      totalBlocks: blocks.length,
      flaggedBlocks: blocks.length,
      excludedBlocks: 0,
      totalWords: 396,
      blocks,
      aiAuditExplanation: '## 1. Summary\nStrong **heuristic** patterns observed — verified ✨.'
    });

    assert.ok(bytes instanceof Uint8Array);
    assert.ok(bytes.length > 500);

    const parsed = await PDFDocument.load(bytes);
    assert.ok(parsed.getPageCount() >= 2, 'Expected multi-page PDF report');

    for (let i = 0; i < parsed.getPageCount(); i++) {
      const stream = getPageStreamText(parsed, i);
      assert.ok(
        stream.includes('0.05 0.05 0.07 rg'),
        `Page ${i + 1} missing dark background fill command`
      );
    }
  });

  it('highlights single bbox and bboxes array and clamps out-of-bounds rectangles', async () => {
    const samplePdf = await makeSamplePdfBuffer();
    const annotated = await createHighlightedPdf(samplePdf, [
      {
        blockIndex: 0,
        exclude: false,
        aiProbability: 92,
        pageNumber: 1,
        bbox: { x0: -50, y0: 710, x1: 999, y1: 740 }
      },
      {
        blockIndex: 1,
        exclude: false,
        aiProbability: 74,
        pageNumber: 1,
        bboxes: [
          { x0: 48, y0: 615, x1: 400, y1: 635 }
        ]
      },
      {
        blockIndex: 2,
        exclude: false,
        aiProbability: 20, // Below threshold
        pageNumber: 1,
        bbox: { x0: 50, y0: 500, x1: 300, y1: 520 }
      }
    ], { threshold: 50 });

    assert.ok(annotated instanceof Uint8Array);
    const loaded = await PDFDocument.load(annotated);
    assert.equal(loaded.getPageCount(), 1);
    assert.ok(annotated.length > samplePdf.length, 'Expected highlight drawing instructions added to PDF');
  });

  it('extracts PDF text and block bounding boxes via pdfjs-dist', async () => {
    const samplePdf = await makeSamplePdfBuffer();
    const doc = await extractDocumentFromBuffer(samplePdf, 'application/pdf', 'sample.pdf');

    assert.equal(doc.isPdf, true);
    assert.ok(doc.text.includes('OmniDetect forensic verification'));
    assert.ok(Array.isArray(doc.pdfBlocks) && doc.pdfBlocks.length >= 2);
    assert.equal(doc.pdfBlocks[0].pageNumber, 1);
    assert.equal(typeof doc.pdfBlocks[0].bbox.x0, 'number');
  });

  it('rejects legacy .doc files with a 400 error', async () => {
    await assert.rejects(
      () => extractDocumentFromBuffer(Buffer.from('fake doc binary'), 'application/msword', 'legacy.doc'),
      (err) => err.statusCode === 400 && /\.doc/i.test(err.message)
    );
  });
});
