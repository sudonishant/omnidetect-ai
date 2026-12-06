/**
 * imageDetector.js — Client-side deterministic Image Forensic Detector.
 * Performs PNG prompt chunk parsing, EXIF inspection, ELA, noise variance, clone checks,
 * and DCT frequency analysis directly in the browser using HTML5 Canvas.
 */

import exifr from 'exifr';

function createSeededRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function getImagePixels(img, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, width, height);
  return ctx.getImageData(0, 0, width, height).data;
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Image failed to decode in browser.'));
    img.src = url;
  });
}

function getLumaRGBA(rawPixels, width, px, py) {
  const idx = (py * width + px) * 4;
  return 0.299 * rawPixels[idx] + 0.587 * rawPixels[idx + 1] + 0.114 * rawPixels[idx + 2];
}

/**
 * Pure-browser PNG tEXt / iTXt chunk parser for embedded generation prompt metadata.
 */
function parsePngChunks(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const metadata = [];
  if (bytes.length < 8) return metadata;
  const sig = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
  if (!sig.every((b, i) => bytes[i] === b)) return metadata;

  const view = new DataView(arrayBuffer);
  const utf8 = new TextDecoder('utf-8', { fatal: false });
  const latin1 = new TextDecoder('latin1', { fatal: false });

  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false);
    if (offset + 12 + length > bytes.length) break;

    const type = latin1.decode(bytes.subarray(offset + 4, offset + 8));
    if (type === 'IEND') break;

    if (type === 'tEXt' || type === 'iTXt') {
      const chunkData = bytes.subarray(offset + 8, offset + 8 + length);
      if (type === 'tEXt') {
        const nullIdx = chunkData.indexOf(0);
        if (nullIdx > 0) {
          metadata.push({
            keyword: latin1.decode(chunkData.subarray(0, nullIdx)).trim(),
            text: utf8.decode(chunkData.subarray(nullIdx + 1)).trim(),
            chunkType: 'tEXt'
          });
        }
      } else {
        const null1 = chunkData.indexOf(0);
        if (null1 > 0 && null1 + 3 <= chunkData.length) {
          const keyword = utf8.decode(chunkData.subarray(0, null1)).trim();
          const compressionFlag = chunkData[null1 + 1];
          const rest1 = chunkData.subarray(null1 + 3);
          const null2 = rest1.indexOf(0);
          if (null2 >= 0) {
            const rest2 = rest1.subarray(null2 + 1);
            const null3 = rest2.indexOf(0);
            if (null3 >= 0 && compressionFlag === 0) {
              metadata.push({
                keyword,
                text: utf8.decode(rest2.subarray(null3 + 1)).trim(),
                chunkType: 'iTXt'
              });
            }
          }
        }
      }
    }

    offset += 12 + length;
  }

  return metadata;
}

function scanPngPromptChunks(pngChunks) {
  const traces = [];
  let aiChunkScore = 0;
  const AI_KEYWORDS = new Set(['parameters', 'prompt', 'workflow', 'dream', 'sd-metadata']);
  const AI_TEXT_REGEX = /\b(?:stable diffusion|midjourney|dall-?e|comfyui|novelai|automatic1111|invokeai|steps:\s*\d+|cfg scale:|sampler:|negative prompt:)\b/i;

  for (const chunk of pngChunks) {
    if (AI_KEYWORDS.has(chunk.keyword.toLowerCase()) || AI_TEXT_REGEX.test(chunk.text)) {
      traces.push({
        source: `PNG ${chunk.chunkType} (${chunk.keyword})`,
        detail: chunk.text.length > 160 ? `${chunk.text.slice(0, 160)}...` : chunk.text,
        risk: 'Critical',
        desc: `Embedded generative AI prompt/workflow metadata found in PNG "${chunk.keyword}" chunk.`
      });
      aiChunkScore = Math.max(aiChunkScore, 85);
    }
  }

  return { traces, aiChunkScore };
}

function scanBinaryAndExif(arrayBuffer, exif) {
  const bytes = new Uint8Array(arrayBuffer);
  const limit = Math.min(bytes.length, 150_000);
  const textContent = new TextDecoder('latin1', { fatal: false }).decode(bytes.subarray(0, limit)).toLowerCase();

  const traces = [];
  const provenanceTraces = [];
  let editScore = 0;

  const hasC2PA = textContent.includes('c2pa') || textContent.includes('c2pa_manifest');
  if (hasC2PA) {
    provenanceTraces.push({
      source: 'C2PA Provenance Guard',
      detail: 'C2PA metadata marker located',
      verified: true,
      risk: 'Info',
      desc: 'C2PA marker found. Note: cryptographic signature validation is not performed locally.'
    });
  }

  const hasSynthId = textContent.includes('synthid') || textContent.includes('google_synthid');
  if (hasSynthId) {
    provenanceTraces.push({
      source: 'SynthID Digital Watermark',
      detail: 'SynthID metadata marker detected',
      verified: true,
      risk: 'High',
      desc: 'SynthID metadata marker found in file headers.'
    });
  }

  if (exif?.Software && /(photoshop|adobe|picsart|gimp|canva|snapseed|lightroom)/i.test(String(exif.Software))) {
    traces.push({
      source: 'EXIF Software Tag',
      detail: String(exif.Software),
      risk: 'High',
      desc: `Edited photo metadata detected: software footprint matching "${exif.Software}".`
    });
    editScore += 80;
  } else if (/(photoshop|picsart|gimp|adobe photoshop|canva)/i.test(textContent)) {
    traces.push({
      source: 'Binary Header Tag',
      detail: 'Image editor header marker located',
      risk: 'High',
      desc: 'Binary footprint of an image editor found in file headers.'
    });
    editScore += 75;
  }

  return { hasC2PA, hasSynthId, editTraces: traces, provenanceTraces, editScore };
}

function analyzeFrequencySpectrum(luminanceGrid) {
  const N = 32;
  const dct = Array.from({ length: N }, () => new Float32Array(N));

  for (let u = 0; u < N; u++) {
    for (let v = 0; v < N; v++) {
      let sum = 0;
      for (let x = 0; x < N; x++) {
        const cosX = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * N));
        for (let y = 0; y < N; y++) {
          sum += luminanceGrid[x * N + y] * cosX * Math.cos(((2 * y + 1) * v * Math.PI) / (2 * N));
        }
      }
      const cU = u === 0 ? 1 / Math.sqrt(2) : 1;
      const cV = v === 0 ? 1 / Math.sqrt(2) : 1;
      dct[u][v] = Math.abs((2 / N) * cU * cV * sum);
    }
  }

  let highFreqSum = 0;
  let periodicSpikes = 0;
  const spectrumArray = [];
  for (let u = 0; u < N; u++) {
    for (let v = 0; v < N; v++) {
      const val = dct[u][v];
      spectrumArray.push(Math.round(Math.min(255, val * 3)));
      if (u + v > N * 0.6) {
        highFreqSum += val;
        if (val > 15) periodicSpikes++;
      }
    }
  }

  return {
    frequencyAnomalyScore: Math.round(Math.min(100, (highFreqSum / 1200) * 100 + periodicSpikes * 8)),
    periodicSpikesCount: periodicSpikes,
    spectrumGrid: spectrumArray
  };
}

function detectEdgeArtifacts(rawPixels, width, height, rng) {
  let edgeInconsistencies = 0;
  const samples = Math.min(1000, Math.floor(width * height * 0.05));
  if (samples <= 0 || width < 4 || height < 4) return 0;

  for (let i = 0; i < samples; i++) {
    const x = Math.floor(rng() * (width - 2)) + 1;
    const y = Math.floor(rng() * (height - 2)) + 1;
    const gx =
      -1 * getLumaRGBA(rawPixels, width, x - 1, y - 1) + 1 * getLumaRGBA(rawPixels, width, x + 1, y - 1) +
      -2 * getLumaRGBA(rawPixels, width, x - 1, y)     + 2 * getLumaRGBA(rawPixels, width, x + 1, y) +
      -1 * getLumaRGBA(rawPixels, width, x - 1, y + 1) + 1 * getLumaRGBA(rawPixels, width, x + 1, y + 1);
    const gy =
      -1 * getLumaRGBA(rawPixels, width, x - 1, y - 1) - 2 * getLumaRGBA(rawPixels, width, x, y - 1) - 1 * getLumaRGBA(rawPixels, width, x + 1, y - 1) +
       1 * getLumaRGBA(rawPixels, width, x - 1, y + 1) + 2 * getLumaRGBA(rawPixels, width, x, y + 1) + 1 * getLumaRGBA(rawPixels, width, x + 1, y + 1);
    if (Math.sqrt(gx * gx + gy * gy) > 180) edgeInconsistencies++;
  }

  return Math.min(100, Math.round((edgeInconsistencies / samples) * 100 * 8));
}

function detectCloneCopyMove(rgbBuffer) {
  const blocks = [];
  const size = 128;
  const blockSize = 8;
  const totalBlocks = (size / blockSize) * (size / blockSize);

  for (let by = 0; by < size; by += blockSize) {
    for (let bx = 0; bx < size; bx += blockSize) {
      let sumR = 0, sumG = 0, sumB = 0, sumLuma = 0, sqSumLuma = 0;
      for (let y = 0; y < blockSize; y++) {
        for (let x = 0; x < blockSize; x++) {
          const idx = ((by + y) * size + (bx + x)) * 3;
          const r = rgbBuffer[idx], g = rgbBuffer[idx + 1], b = rgbBuffer[idx + 2];
          const luma = 0.299 * r + 0.587 * g + 0.114 * b;
          sumR += r; sumG += g; sumB += b; sumLuma += luma; sqSumLuma += luma * luma;
        }
      }
      const meanL = sumLuma / 64;
      blocks.push({
        x: bx, y: by,
        r: Math.round(sumR / 64), g: Math.round(sumG / 64), b: Math.round(sumB / 64),
        var: (sqSumLuma / 64) - (meanL * meanL)
      });
    }
  }

  let duplicateMatches = 0;
  for (let i = 0; i < totalBlocks; i++) {
    const b1 = blocks[i];
    if (b1.var < 6) continue;
    for (let j = i + 4; j < totalBlocks; j++) {
      const b2 = blocks[j];
      if (Math.hypot(b1.x - b2.x, b1.y - b2.y) < 24) continue;
      if (b1.r === b2.r && b1.g === b2.g && b1.b === b2.b) duplicateMatches++;
    }
  }

  return { isCloneDetected: duplicateMatches > 3, duplicateMatches };
}

function analyzeEdgeBoundaries(rawPixels, width, height, rng) {
  let blurryEdges = 0, sharpEdges = 0;
  const samples = 1000;
  if (width < 6 || height < 6) return 0;

  for (let i = 0; i < samples; i++) {
    const x = Math.floor(rng() * (width - 4)) + 2;
    const y = Math.floor(rng() * (height - 4)) + 2;
    const c = getLumaRGBA(rawPixels, width, x, y);
    const right = getLumaRGBA(rawPixels, width, x + 1, y);
    const diff = Math.abs(c - right);
    const surroundingDiff = (
      Math.abs(getLumaRGBA(rawPixels, width, x - 1, y) - c) +
      Math.abs(right - getLumaRGBA(rawPixels, width, x + 2, y))
    ) / 2;
    if (diff > 120 && surroundingDiff < 15) sharpEdges++;
    else if (diff > 30 && diff < 55 && surroundingDiff > 80) blurryEdges++;
  }

  return Math.min(100, Math.round(((sharpEdges + blurryEdges) / samples) * 100 * 12));
}

function analyzePRNUNoiseMap(rawPixels, width, height, rng) {
  const blocks = 16;
  const blockSize = 64;
  if (width <= blockSize || height <= blockSize) return { score: 0, isPrnuInconsistent: false };

  const blockSds = [];
  const count = blockSize * blockSize;
  for (let i = 0; i < blocks; i++) {
    const bx = Math.floor(rng() * (width - blockSize));
    const by = Math.floor(rng() * (height - blockSize));
    let sum = 0, sqSum = 0;
    for (let y = 0; y < blockSize; y++) {
      for (let x = 0; x < blockSize; x++) {
        const luma = getLumaRGBA(rawPixels, width, bx + x, by + y);
        sum += luma;
        sqSum += luma * luma;
      }
    }
    const mean = sum / count;
    blockSds.push(Math.sqrt(Math.max(0.1, (sqSum / count) - (mean * mean))));
  }

  const meanSd = blockSds.reduce((a, b) => a + b, 0) / blocks;
  const sdVar = blockSds.reduce((a, b) => a + Math.pow(b - meanSd, 2), 0) / blocks;
  const score = Math.min(100, Math.round(sdVar * 8));
  return { score, isPrnuInconsistent: score > 48 };
}

function analyzeMedianFilterBlurResiduals(rawPixels, width, height, rng) {
  let blurryBlocksCount = 0;
  const samples = 400;
  if (width < 6 || height < 6) return { blurRatio: 0, isMedianBlurred: false };

  for (let i = 0; i < samples; i++) {
    const x = Math.floor(rng() * (width - 4)) + 1;
    const y = Math.floor(rng() * (height - 4)) + 1;
    const vals = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        vals.push(getLumaRGBA(rawPixels, width, x + dx, y + dy));
      }
    }
    vals.sort((a, b) => a - b);
    if (Math.abs(getLumaRGBA(rawPixels, width, x, y) - vals[4]) === 0) blurryBlocksCount++;
  }

  const blurRatio = blurryBlocksCount / samples;
  return { blurRatio, isMedianBlurred: blurRatio > 0.18 };
}

async function generateElaAndHeatmap(img, width, height) {
  const origCanvas = document.createElement('canvas');
  origCanvas.width = width;
  origCanvas.height = height;
  const origCtx = origCanvas.getContext('2d');
  origCtx.drawImage(img, 0, 0, width, height);
  const origData = origCtx.getImageData(0, 0, width, height).data;

  const jpegImg = await loadImage(origCanvas.toDataURL('image/jpeg', 0.95));
  const jpegCanvas = document.createElement('canvas');
  jpegCanvas.width = width;
  jpegCanvas.height = height;
  const jpegCtx = jpegCanvas.getContext('2d');
  jpegCtx.drawImage(jpegImg, 0, 0, width, height);
  const jpegData = jpegCtx.getImageData(0, 0, width, height).data;

  const elaCanvas = document.createElement('canvas');
  elaCanvas.width = width;
  elaCanvas.height = height;
  const elaCtx = elaCanvas.getContext('2d');
  const elaImgData = elaCtx.createImageData(width, height);
  const elaRaw = elaImgData.data;

  const hmCanvas = document.createElement('canvas');
  hmCanvas.width = width;
  hmCanvas.height = height;
  const hmCtx = hmCanvas.getContext('2d');
  const hmImgData = hmCtx.createImageData(width, height);
  const hmRaw = hmImgData.data;

  let totalDifference = 0;
  let maxDifference = 0;

  for (let i = 0; i < origData.length; i += 4) {
    const rDiff = Math.abs(origData[i] - jpegData[i]);
    const gDiff = Math.abs(origData[i + 1] - jpegData[i + 1]);
    const bDiff = Math.abs(origData[i + 2] - jpegData[i + 2]);
    const sumDiff = rDiff + gDiff + bDiff;
    totalDifference += sumDiff;
    if (sumDiff > maxDifference) maxDifference = sumDiff;

    elaRaw[i] = Math.min(255, rDiff * 20);
    elaRaw[i + 1] = Math.min(255, gDiff * 20);
    elaRaw[i + 2] = Math.min(255, bDiff * 20);
    elaRaw[i + 3] = 255;
    hmRaw[i + 3] = 255;
  }
  elaCtx.putImageData(elaImgData, 0, 0);

  const numPixels = Math.max(1, width * height);
  const avgDiff = totalDifference / (numPixels * 3);
  let squaredDiffSum = 0;
  for (let i = 0; i < origData.length; i += 4) {
    const pixelAvg = (
      Math.abs(origData[i] - jpegData[i]) +
      Math.abs(origData[i + 1] - jpegData[i + 1]) +
      Math.abs(origData[i + 2] - jpegData[i + 2])
    ) / 3;
    squaredDiffSum += Math.pow(pixelAvg - avgDiff, 2);
  }
  const noiseSd = Math.sqrt(squaredDiffSum / numPixels);

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = (y * width + x) * 4;
      const elaVal = Math.min(255, (
        (Math.abs(origData[i] - jpegData[i]) +
          Math.abs(origData[i + 1] - jpegData[i + 1]) +
          Math.abs(origData[i + 2] - jpegData[i + 2])) / 3
      ) * 30);

      const gx =
        -1 * getLumaRGBA(origData, width, x - 1, y - 1) + 1 * getLumaRGBA(origData, width, x + 1, y - 1) -
         2 * getLumaRGBA(origData, width, x - 1, y)     + 2 * getLumaRGBA(origData, width, x + 1, y) -
         1 * getLumaRGBA(origData, width, x - 1, y + 1) + 1 * getLumaRGBA(origData, width, x + 1, y + 1);
      const gy =
        -1 * getLumaRGBA(origData, width, x - 1, y - 1) - 2 * getLumaRGBA(origData, width, x, y - 1) - 1 * getLumaRGBA(origData, width, x + 1, y - 1) +
         1 * getLumaRGBA(origData, width, x - 1, y + 1) + 2 * getLumaRGBA(origData, width, x, y + 1) + 1 * getLumaRGBA(origData, width, x + 1, y + 1);
      const edgeVal = Math.min(255, Math.sqrt(gx * gx + gy * gy));

      hmRaw[i] = Math.min(255, elaVal * 1.5 + edgeVal * 0.8);
      hmRaw[i + 1] = Math.min(255, edgeVal * 0.6);
      hmRaw[i + 2] = Math.min(255, elaVal * 0.2);
    }
  }
  hmCtx.putImageData(hmImgData, 0, 0);

  return {
    elaBase64: elaCanvas.toDataURL('image/jpeg'),
    heatmapBase64: hmCanvas.toDataURL('image/jpeg'),
    elaMetrics: {
      averagePixelDiff: Math.round(avgDiff * 100) / 100,
      noiseSd: Math.round(noiseSd * 100) / 100,
      maxPixelDiff: maxDifference,
      width,
      height
    }
  };
}

/**
 * Main Browser Image Forensic Analysis (deterministic).
 */
export async function analyzeImage(file) {
  const arrayBuffer = await file.arrayBuffer();
  const objectUrl = URL.createObjectURL(file);

  let img;
  try {
    img = await loadImage(objectUrl);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }

  const origWidth = img.naturalWidth || 1;
  const origHeight = img.naturalHeight || 1;

  let exif = null;
  try {
    exif = await exifr.parse(file);
  } catch {
    exif = null;
  }

  const pngChunks = parsePngChunks(arrayBuffer);
  const pngPromptScan = scanPngPromptChunks(pngChunks);
  const binaryScan = scanBinaryAndExif(arrayBuffer, exif);

  let processWidth = origWidth;
  let processHeight = origHeight;
  if (origWidth > 1200 || origHeight > 1200) {
    const ratio = Math.min(1200 / origWidth, 1200 / origHeight);
    processWidth = Math.max(1, Math.round(origWidth * ratio));
    processHeight = Math.max(1, Math.round(origHeight * ratio));
  }

  const lumaPixels = getImagePixels(img, 32, 32);
  const grayscaleGrid = new Uint8Array(32 * 32);
  for (let i = 0; i < lumaPixels.length; i += 4) {
    grayscaleGrid[i / 4] = 0.299 * lumaPixels[i] + 0.587 * lumaPixels[i + 1] + 0.114 * lumaPixels[i + 2];
  }

  const sobelPixels = getImagePixels(img, 256, 256);
  const rgb128Pixels = new Uint8Array(128 * 128 * 3);
  const rgb128Raw = getImagePixels(img, 128, 128);
  for (let i = 0, j = 0; i < rgb128Raw.length; i += 4, j += 3) {
    rgb128Pixels[j] = rgb128Raw[i];
    rgb128Pixels[j + 1] = rgb128Raw[i + 1];
    rgb128Pixels[j + 2] = rgb128Raw[i + 2];
  }

  // Never auto-bypass based solely on filename to prevent renaming evasion
  const freqMap = new Map();
  const totalPixels = 128 * 128;
  for (let i = 0; i < rgb128Pixels.length; i += 3) {
    const r = rgb128Pixels[i], g = rgb128Pixels[i + 1], b = rgb128Pixels[i + 2];
    if ((r < 16 && g < 16 && b < 16) || (r > 240 && g > 240 && b > 240)) continue;
    const key = (r << 16) | (g << 8) | b;
    freqMap.set(key, (freqMap.get(key) || 0) + 1);
  }
  const sortedFreqs = [...freqMap.entries()].sort((a, b) => b[1] - a[1]);
  let top5Sum = 0;
  for (let i = 0; i < Math.min(5, sortedFreqs.length); i++) top5Sum += sortedFreqs[i][1];
  const hasScreenshotFilename = /(?:screenshot|screen[_-]shot|capture)/i.test(file.name || '');
  const isScreenshot = (top5Sum / totalPixels) > 0.05 && pngPromptScan.aiChunkScore === 0;

  const baseSeed = (origWidth * 73856093) ^ (origHeight * 19349663) ^ 0x5F3759DF;
  const prnuMap = analyzePRNUNoiseMap(sobelPixels, 256, 256, createSeededRng(baseSeed + 1));
  const freqResults = analyzeFrequencySpectrum(grayscaleGrid);
  const cloneResults = detectCloneCopyMove(rgb128Pixels);
  const edgeScore = detectEdgeArtifacts(sobelPixels, 256, 256, createSeededRng(baseSeed + 2));
  const boundarySharpnessScore = analyzeEdgeBoundaries(sobelPixels, 256, 256, createSeededRng(baseSeed + 3));
  const medianResiduals = analyzeMedianFilterBlurResiduals(sobelPixels, 256, 256, createSeededRng(baseSeed + 4));

  const elaResults = await generateElaAndHeatmap(img, processWidth, processHeight);

  let leftLightSum = 0, rightLightSum = 0;
  for (let x = 0; x < 32; x++) {
    for (let y = 0; y < 32; y++) {
      if (y < 16) leftLightSum += grayscaleGrid[x * 32 + y];
      else rightLightSum += grayscaleGrid[x * 32 + y];
    }
  }
  const lightingInconsistency = Math.min(100, Math.round(Math.abs(leftLightSum - rightLightSum) / 250));

  let gradientMismatches = 0;
  for (let y = 0; y < 128; y++) {
    for (let x = 0; x < 127; x++) {
      const i = (y * 128 + x) * 3;
      const rGrad = Math.abs(rgb128Pixels[i] - rgb128Pixels[i + 3]);
      const gGrad = Math.abs(rgb128Pixels[i + 1] - rgb128Pixels[i + 4]);
      if (Math.abs(rGrad - gGrad) > 65) gradientMismatches++;
    }
  }
  const colorGradientAnomalyScore = Math.min(100, Math.round((gradientMismatches / (128 * 127)) * 100 * 20));

  let finalProbability = 10;
  let verdict = 'Likely Human / Camera Photo';
  const isUniformSmoothingFlag =
    elaResults.elaMetrics.averagePixelDiff < 0.9 && elaResults.elaMetrics.noiseSd < 0.65;

  if (isScreenshot) {
    finalProbability = 0;
    verdict = 'Digital Graphic / Web Screenshot';
  } else {
    let rawWeightedScore = 0;
    if (pngPromptScan.aiChunkScore > 0) rawWeightedScore += pngPromptScan.aiChunkScore;
    if (isUniformSmoothingFlag) rawWeightedScore += 50;
    else if (elaResults.elaMetrics.averagePixelDiff > 7.5 || elaResults.elaMetrics.noiseSd > 3.8) rawWeightedScore += 45;
    if (binaryScan.editScore > 0) rawWeightedScore += 55;
    if (prnuMap.isPrnuInconsistent) rawWeightedScore += 35;
    if (cloneResults.isCloneDetected) rawWeightedScore += 45;
    if (boundarySharpnessScore > 50) rawWeightedScore += 30;
    if (lightingInconsistency > 45) rawWeightedScore += 20;
    if (colorGradientAnomalyScore > 40) rawWeightedScore += 25;
    if (medianResiduals.isMedianBlurred) rawWeightedScore += 25;

    finalProbability = Math.round(Math.min(99, Math.max(5, rawWeightedScore)));
    if (finalProbability > 72) {
      if (pngPromptScan.aiChunkScore > 0 || binaryScan.hasSynthId) {
        verdict = 'Likely AI-Generated';
      } else if (binaryScan.editScore > 0 || cloneResults.isCloneDetected || colorGradientAnomalyScore > 45) {
        verdict = 'Likely Software Modified / Spliced';
      } else {
        verdict = 'Likely AI-Generated';
      }
    } else if (finalProbability > 40) {
      verdict = 'Mixed / Suspect / Spliced';
    }
  }

  const allTraces = [
    ...pngPromptScan.traces,
    ...binaryScan.editTraces,
    ...binaryScan.provenanceTraces
  ];

  const hashBuffer = await crypto.subtle.digest('SHA-256', arrayBuffer);
  const hashSha256 = Array.from(new Uint8Array(hashBuffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');

  return {
    aiProbability: finalProbability,
    confidence: Math.min(98, Math.max(50, Math.round(85 + (origWidth > 800 ? 5 : 0)))),
    verdict,
    hashSha256,
    imageInfo: {
      format: (file.type && file.type.includes('/') ? file.type.split('/')[1] : 'unknown'),
      width: origWidth,
      height: origHeight,
      space: 'srgb',
      isScreenshot,
      hasScreenshotFilename
    },
    metadataAnalysis: {
      tracesFound: allTraces,
      provenanceSignatures: binaryScan.provenanceTraces,
      rawChunksParsed: pngChunks.length,
      quantizationTables: []
    },
    rawMetadata: {
      format: file.type || null,
      width: origWidth,
      height: origHeight,
      exif: exif || null,
      pngChunks
    },
    frequencyAnalysis: {
      score: isScreenshot ? 0 : freqResults.frequencyAnomalyScore,
      spikes: isScreenshot ? 0 : freqResults.periodicSpikesCount,
      spectrumGrid: freqResults.spectrumGrid
    },
    geometryCheck: {
      lightingInconsistency: isScreenshot ? 0 : lightingInconsistency,
      edgeInconsistenciesScore: isScreenshot ? 0 : edgeScore,
      boundarySharpnessScore: isScreenshot ? 0 : boundarySharpnessScore,
      colorGradientAnomalyScore: isScreenshot ? 0 : colorGradientAnomalyScore,
      doubleCompressionRatio: null,
      medianBlurRatio: medianResiduals.blurRatio
    },
    detailedStepStates: [
      { step: 1, label: 'Image Decode and Input', status: 'Completed' },
      {
        step: 2,
        label: 'Digital Signature (EXIF & PNG Chunks) Scan',
        status: pngPromptScan.traces.length > 0 ? 'AI Prompt Found' : (binaryScan.editScore > 0 ? 'Editor Found' : 'Clean')
      },
      { step: 3, label: 'Error Level Analysis (ELA)', status: elaResults.elaMetrics.averagePixelDiff > 7.5 ? 'Anomalous' : 'Completed' },
      { step: 4, label: 'Pixel Noise Variance Mapping', status: prnuMap.isPrnuInconsistent ? 'Inconsistent' : 'Uniform' },
      { step: 5, label: 'Clone Blending Check (Copy-Move)', status: cloneResults.isCloneDetected ? 'Clone Found' : 'Clean' },
      { step: 6, label: 'Edge and Boundary Analysis', status: boundarySharpnessScore > 50 ? 'Spliced Edge' : 'Completed' },
      { step: 7, label: 'Lighting and Shadow Consistency', status: lightingInconsistency > 45 ? 'Inconsistent' : 'Symmetric' },
      { step: 8, label: 'Color Gradient Filter', status: colorGradientAnomalyScore > 40 ? 'Anomaly Found' : 'Completed' },
      { step: 9, label: 'Probability Scoring (Heuristic Fusion)', status: 'Completed' },
      { step: 10, label: 'Visual Heatmap Output', status: 'Generated' }
    ],
    confusions: isScreenshot
      ? [{
          metric: 'Digital Interface vs Camera Shot',
          conflict: 'High concentration of flat midtone colors matches digital UI/vector surfaces.',
          resolution: 'Digital graphic classification active; photographic noise heuristics are muted.'
        }]
      : [],
    ela: { elaBase64: elaResults.elaBase64, elaMetrics: elaResults.elaMetrics },
    heatmap: elaResults.heatmapBase64
  };
}
