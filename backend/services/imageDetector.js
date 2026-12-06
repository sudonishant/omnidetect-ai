import sharp from 'sharp';
import exifr from 'exifr';

/**
 * Deterministic Mulberry32 PRNG so repeated scans of the same image produce identical scores.
 * @param {number} seed
 * @returns {() => number}
 */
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

/**
 * Parse PNG tEXt and iTXt chunks for embedded generation prompt metadata.
 */
export function parsePngChunks(buffer) {
  const metadata = [];
  if (!buffer || buffer.length < 8) return metadata;

  const isPng = buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
  if (!isPng) return metadata;

  let offset = 8;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    if (offset + 12 + length > buffer.length) break;

    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (type === 'IEND') break;

    if (type === 'tEXt' || type === 'iTXt') {
      try {
        const chunkData = buffer.subarray(offset + 8, offset + 8 + length);

        if (type === 'tEXt') {
          const nullIndex = chunkData.indexOf(0);
          if (nullIndex > 0) {
            const keyword = chunkData.toString('latin1', 0, nullIndex).trim();
            const text = chunkData.toString('utf-8', nullIndex + 1).trim();
            metadata.push({ keyword, text, chunkType: 'tEXt' });
          }
        } else if (type === 'iTXt') {
          const nullIndex1 = chunkData.indexOf(0);
          if (nullIndex1 > 0 && nullIndex1 + 3 <= chunkData.length) {
            const keyword = chunkData.toString('utf-8', 0, nullIndex1).trim();
            const compressionFlag = chunkData[nullIndex1 + 1];
            const remaining = chunkData.subarray(nullIndex1 + 3);

            const nullIndex2 = remaining.indexOf(0);
            if (nullIndex2 >= 0) {
              const remaining2 = remaining.subarray(nullIndex2 + 1);
              const nullIndex3 = remaining2.indexOf(0);
              if (nullIndex3 >= 0 && compressionFlag === 0) {
                const text = remaining2.subarray(nullIndex3 + 1).toString('utf-8').trim();
                metadata.push({ keyword, text, chunkType: 'iTXt' });
              }
            }
          }
        }
      } catch (err) {
        console.warn(`[ImageDetector] Error parsing PNG chunk ${type}:`, err.message);
      }
    }

    offset += 12 + length;
  }

  return metadata;
}

/**
 * Inspects parsed PNG text chunks for Stable Diffusion, ComfyUI, Midjourney, DALL-E, or NovelAI tags.
 */
function scanPngPromptChunks(pngChunks) {
  const traces = [];
  let aiChunkScore = 0;

  const AI_KEYWORDS = new Set(['parameters', 'prompt', 'workflow', 'dream', 'sd-metadata']);
  const AI_TEXT_REGEX = /\b(?:stable diffusion|midjourney|dall-?e|comfyui|novelai|automatic1111|invokeai|steps:\s*\d+|cfg scale:|sampler:|negative prompt:)\b/i;

  for (const chunk of pngChunks) {
    const kwLower = chunk.keyword.toLowerCase();
    const matchedKeyword = AI_KEYWORDS.has(kwLower);
    const matchedContent = AI_TEXT_REGEX.test(chunk.text);

    if (matchedKeyword || matchedContent) {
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

/**
 * Checks raw buffer bytes for C2PA provenance blocks and SynthID strings (case-insensitive).
 */
function scanProvenanceSignatures(buffer) {
  const traces = [];
  const head = buffer.subarray(0, 150000).toString('latin1').toLowerCase();

  const hasC2PA = head.includes('c2pa') || buffer.includes(Buffer.from('c2pa', 'ascii'));
  if (hasC2PA) {
    traces.push({
      source: 'C2PA Provenance Guard',
      detail: 'C2PA metadata marker located',
      verified: true,
      risk: 'Info',
      desc: 'C2PA marker found. Note: cryptographic signature validation is not performed locally.'
    });
  }

  const hasSynthId = head.includes('synthid') || head.includes('google_synthid');
  if (hasSynthId) {
    traces.push({
      source: 'SynthID Digital Watermark',
      detail: 'SynthID metadata marker detected',
      verified: true,
      risk: 'High',
      desc: 'SynthID metadata marker found in file headers.'
    });
  }

  return {
    hasC2PA,
    hasSynthId,
    provenanceTraces: traces
  };
}

/**
 * Scans EXIF Software tag and binary header markers for editing software footprints.
 */
function scanEditingSignatures(exif, buffer) {
  const traces = [];
  let editScore = 0;
  const bufferString = buffer.subarray(0, 150000).toString('latin1').toLowerCase();

  if (exif?.Software) {
    const sw = String(exif.Software).toLowerCase();
    if (/(photoshop|adobe|picsart|gimp|canva|snapseed|lightroom)/i.test(sw)) {
      traces.push({
        source: 'EXIF Software Tag',
        detail: String(exif.Software),
        risk: 'High',
        desc: `Edited photo metadata detected: software footprint matching "${exif.Software}".`
      });
      editScore += 80;
    }
  }

  if (traces.length === 0 && /(photoshop|picsart|gimp|adobe photoshop)/i.test(bufferString)) {
    traces.push({
      source: 'Binary Header Tag',
      detail: 'Image editor header marker located',
      risk: 'High',
      desc: 'Binary footprint of an image editor found in file headers.'
    });
    editScore += 75;
  }

  return { traces, editScore };
}

/**
 * Discrete Cosine Transform (32x32) for periodic high-frequency spikes.
 */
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
  const threshold = 15;
  const spectrumArray = [];

  for (let u = 0; u < N; u++) {
    for (let v = 0; v < N; v++) {
      const val = dct[u][v];
      spectrumArray.push(Math.round(Math.min(255, val * 3)));
      if (u + v > N * 0.6) {
        highFreqSum += val;
        if (val > threshold) periodicSpikes++;
      }
    }
  }

  const frequencyAnomalyScore = Math.min(100, (highFreqSum / 1200) * 100 + periodicSpikes * 8);
  return {
    frequencyAnomalyScore: Math.round(frequencyAnomalyScore),
    periodicSpikesCount: periodicSpikes,
    spectrumGrid: spectrumArray
  };
}

function getLumaRGBA(rawPixels, width, px, py) {
  const idx = (py * width + px) * 4;
  return 0.299 * rawPixels[idx] + 0.587 * rawPixels[idx + 1] + 0.114 * rawPixels[idx + 2];
}

/**
 * Deterministic Sobel edge artifact sampling.
 */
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

    if (Math.sqrt(gx * gx + gy * gy) > 180) {
      edgeInconsistencies++;
    }
  }

  const edgeScore = (edgeInconsistencies / samples) * 100;
  return Math.min(100, Math.round(edgeScore * 8));
}

/**
 * Copy-Move clone detector over 8x8 blocks of a 128x128 RGB grid.
 */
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
          const r = rgbBuffer[idx];
          const g = rgbBuffer[idx + 1];
          const b = rgbBuffer[idx + 2];
          const luma = 0.299 * r + 0.587 * g + 0.114 * b;
          sumR += r;
          sumG += g;
          sumB += b;
          sumLuma += luma;
          sqSumLuma += luma * luma;
        }
      }

      const meanL = sumLuma / 64;
      blocks.push({
        x: bx,
        y: by,
        r: Math.round(sumR / 64),
        g: Math.round(sumG / 64),
        b: Math.round(sumB / 64),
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
      const dist = Math.hypot(b1.x - b2.x, b1.y - b2.y);
      if (dist < 24) continue;
      if (b1.r === b2.r && b1.g === b2.g && b1.b === b2.b) {
        duplicateMatches++;
      }
    }
  }

  return {
    isCloneDetected: duplicateMatches > 3,
    duplicateMatches
  };
}

/**
 * Deterministic edge & boundary sharpness/blur scanner.
 */
function analyzeEdgeBoundaries(rawPixels, width, height, rng) {
  let blurryEdges = 0;
  let sharpEdges = 0;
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

/**
 * Deterministic block luminance noise variance mapping.
 */
function analyzePRNUNoiseMap(rawPixels, width, height, rng) {
  const blocks = 16;
  const blockSize = 64;
  if (width <= blockSize || height <= blockSize) {
    return { score: 0, isPrnuInconsistent: false };
  }

  const getBlockNoiseSd = (bx, by) => {
    let sum = 0, sqSum = 0;
    const count = blockSize * blockSize;
    for (let y = 0; y < blockSize; y++) {
      for (let x = 0; x < blockSize; x++) {
        const luma = getLumaRGBA(rawPixels, width, bx + x, by + y);
        sum += luma;
        sqSum += luma * luma;
      }
    }
    const mean = sum / count;
    return Math.sqrt(Math.max(0.1, (sqSum / count) - (mean * mean)));
  };

  const blockSds = [];
  for (let i = 0; i < blocks; i++) {
    const bx = Math.floor(rng() * (width - blockSize));
    const by = Math.floor(rng() * (height - blockSize));
    blockSds.push(getBlockNoiseSd(bx, by));
  }

  const meanSd = blockSds.reduce((a, b) => a + b, 0) / blocks;
  const sdVar = blockSds.reduce((a, b) => a + Math.pow(b - meanSd, 2), 0) / blocks;
  const score = Math.min(100, Math.round(sdVar * 8));

  return { score, isPrnuInconsistent: score > 48 };
}

/**
 * Deterministic 3x3 median filter residual scan.
 */
function analyzeMedianFilterBlurResiduals(rawPixels, width, height, rng) {
  let blurryBlocksCount = 0;
  const samples = 400;
  if (width < 6 || height < 6) {
    return { blurRatio: 0, isMedianBlurred: false };
  }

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
    const center = getLumaRGBA(rawPixels, width, x, y);
    if (Math.abs(center - vals[4]) === 0) {
      blurryBlocksCount++;
    }
  }

  const blurRatio = blurryBlocksCount / samples;
  return { blurRatio, isMedianBlurred: blurRatio > 0.18 };
}

/**
 * Computes ELA map, anomaly heatmap, and multi-quality JPEG double-compression curve
 * reusing a single resized source decode and JPEG-95 re-encode.
 */
async function generateElaHeatmapAndCompression(buffer, processWidth, processHeight) {
  try {
    const resizedBuffer = await sharp(buffer)
      .resize(processWidth, processHeight)
      .toBuffer();

    const [origRaw, jpeg95Buffer, jpeg80Buffer] = await Promise.all([
      sharp(resizedBuffer).ensureAlpha().raw().toBuffer(),
      sharp(resizedBuffer).jpeg({ quality: 95 }).toBuffer(),
      sharp(resizedBuffer).jpeg({ quality: 80 }).toBuffer()
    ]);

    const [jpeg95Raw, jpeg80Raw] = await Promise.all([
      sharp(jpeg95Buffer).ensureAlpha().raw().toBuffer(),
      sharp(jpeg80Buffer).ensureAlpha().raw().toBuffer()
    ]);

    const diffRaw = Buffer.alloc(origRaw.length);
    const heatmapRaw = Buffer.alloc(origRaw.length);
    const elaScale = 20;
    const hmScale = 30;
    let totalDiff95 = 0;
    let totalDiff80 = 0;
    let maxDifference = 0;

    for (let i = 0; i < origRaw.length; i += 4) {
      const rDiff = Math.abs(origRaw[i] - jpeg95Raw[i]);
      const gDiff = Math.abs(origRaw[i + 1] - jpeg95Raw[i + 1]);
      const bDiff = Math.abs(origRaw[i + 2] - jpeg95Raw[i + 2]);
      const sumDiff = rDiff + gDiff + bDiff;

      totalDiff95 += sumDiff;
      if (sumDiff > maxDifference) maxDifference = sumDiff;

      totalDiff80 +=
        Math.abs(origRaw[i] - jpeg80Raw[i]) +
        Math.abs(origRaw[i + 1] - jpeg80Raw[i + 1]) +
        Math.abs(origRaw[i + 2] - jpeg80Raw[i + 2]);

      diffRaw[i] = Math.min(255, rDiff * elaScale);
      diffRaw[i + 1] = Math.min(255, gDiff * elaScale);
      diffRaw[i + 2] = Math.min(255, bDiff * elaScale);
      diffRaw[i + 3] = 255;
      heatmapRaw[i + 3] = 255;
    }

    const numPixels = Math.max(1, processWidth * processHeight);
    const avgDiff95 = totalDiff95 / (numPixels * 3);
    const avgDiff80 = totalDiff80 / (numPixels * 3);

    let squaredDiffSum = 0;
    for (let i = 0; i < origRaw.length; i += 4) {
      const pixelAvg = (
        Math.abs(origRaw[i] - jpeg95Raw[i]) +
        Math.abs(origRaw[i + 1] - jpeg95Raw[i + 1]) +
        Math.abs(origRaw[i + 2] - jpeg95Raw[i + 2])
      ) / 3;
      squaredDiffSum += Math.pow(pixelAvg - avgDiff95, 2);
    }
    const noiseSd = Math.sqrt(squaredDiffSum / numPixels);

    for (let y = 1; y < processHeight - 1; y++) {
      for (let x = 1; x < processWidth - 1; x++) {
        const i = (y * processWidth + x) * 4;
        const elaVal = Math.min(255, (
          (Math.abs(origRaw[i] - jpeg95Raw[i]) +
            Math.abs(origRaw[i + 1] - jpeg95Raw[i + 1]) +
            Math.abs(origRaw[i + 2] - jpeg95Raw[i + 2])) / 3
        ) * hmScale);

        const gx =
          -1 * getLumaRGBA(origRaw, processWidth, x - 1, y - 1) + 1 * getLumaRGBA(origRaw, processWidth, x + 1, y - 1) -
           2 * getLumaRGBA(origRaw, processWidth, x - 1, y)     + 2 * getLumaRGBA(origRaw, processWidth, x + 1, y) -
           1 * getLumaRGBA(origRaw, processWidth, x - 1, y + 1) + 1 * getLumaRGBA(origRaw, processWidth, x + 1, y + 1);
        const gy =
          -1 * getLumaRGBA(origRaw, processWidth, x - 1, y - 1) - 2 * getLumaRGBA(origRaw, processWidth, x, y - 1) - 1 * getLumaRGBA(origRaw, processWidth, x + 1, y - 1) +
           1 * getLumaRGBA(origRaw, processWidth, x - 1, y + 1) + 2 * getLumaRGBA(origRaw, processWidth, x, y + 1) + 1 * getLumaRGBA(origRaw, processWidth, x + 1, y + 1);
        const edgeVal = Math.min(255, Math.sqrt(gx * gx + gy * gy));

        heatmapRaw[i] = Math.min(255, elaVal * 1.5 + edgeVal * 0.8);
        heatmapRaw[i + 1] = Math.min(255, edgeVal * 0.6);
        heatmapRaw[i + 2] = Math.min(255, elaVal * 0.2);
      }
    }

    const [elaBuffer, heatmapBuffer] = await Promise.all([
      sharp(diffRaw, { raw: { width: processWidth, height: processHeight, channels: 4 } }).jpeg().toBuffer(),
      sharp(heatmapRaw, { raw: { width: processWidth, height: processHeight, channels: 4 } }).jpeg().toBuffer()
    ]);

    const ratio = avgDiff95 / Math.max(0.1, avgDiff80);
    return {
      elaResults: {
        elaBase64: `data:image/jpeg;base64,${elaBuffer.toString('base64')}`,
        elaMetrics: {
          averagePixelDiff: Math.round(avgDiff95 * 100) / 100,
          noiseSd: Math.round(noiseSd * 100) / 100,
          maxPixelDiff: maxDifference,
          width: processWidth,
          height: processHeight
        }
      },
      heatmapBase64: `data:image/jpeg;base64,${heatmapBuffer.toString('base64')}`,
      doubleCompression: {
        ratio: Math.round(ratio * 1000) / 1000,
        isDoubleCompressed: ratio > 0.62
      }
    };
  } catch (error) {
    console.error('[ImageDetector] Error generating ELA/heatmap:', error.message);
    return {
      elaResults: { elaBase64: null, elaMetrics: { error: error.message } },
      heatmapBase64: null,
      doubleCompression: { ratio: 0, isDoubleCompressed: false }
    };
  }
}

/**
 * Extract JPEG quantization DQT tables.
 */
function extractQuantizationTables(buffer) {
  const tables = [];
  if (buffer.length < 4 || buffer[0] !== 0xFF || buffer[1] !== 0xD8) return tables;

  let offset = 2;
  while (offset < buffer.length - 4) {
    if (buffer[offset] === 0xFF) {
      const marker = buffer[offset + 1];
      if (marker === 0xD9 || marker === 0xDA) break;

      if (marker === 0xDB) {
        const length = buffer.readUInt16BE(offset + 2);
        if (length < 2 || offset + 2 + length > buffer.length) break;
        let segmentOffset = offset + 4;
        const segmentEnd = offset + 2 + length;

        while (segmentOffset < segmentEnd) {
          const info = buffer[segmentOffset];
          const tableId = info & 0x0F;
          const precision = (info >> 4) & 0x0F;
          const tableSize = precision === 0 ? 64 : 128;

          if (segmentOffset + 1 + tableSize <= segmentEnd) {
            const tableData = [];
            const rawTable = buffer.subarray(segmentOffset + 1, segmentOffset + 1 + tableSize);
            for (let i = 0; i < 64; i++) {
              tableData.push(precision === 0 ? rawTable[i] : rawTable.readUInt16BE(i * 2));
            }
            tables.push({
              id: tableId,
              type: tableId === 0 ? 'Luminance' : 'Chrominance',
              precision: precision === 0 ? '8-bit' : '16-bit',
              matrix: tableData
            });
            segmentOffset += 1 + tableSize;
          } else {
            break;
          }
        }
        offset += 2 + length;
      } else if (marker >= 0xD0 && marker <= 0xD7) {
        offset += 2;
      } else {
        const length = buffer.readUInt16BE(offset + 2);
        if (length < 2) break;
        offset += 2 + length;
      }
    } else {
      offset++;
    }
  }
  return tables;
}

/**
 * Main Image AI & Edit Detection Engine (10-Step Deterministic Pipeline).
 */
export async function analyzeImage(buffer, originalName = '') {
  const metadata = await sharp(buffer).metadata();

  let exif = null;
  try {
    exif = await exifr.parse(buffer);
  } catch (err) {
    console.log('[ImageDetector] No EXIF retrieved:', err.message);
  }

  const pngChunks = parsePngChunks(buffer);
  const pngPromptScan = scanPngPromptChunks(pngChunks);
  const provenanceInfo = scanProvenanceSignatures(buffer);
  const editSignatures = scanEditingSignatures(exif, buffer);

  let processWidth = metadata.width || 1;
  let processHeight = metadata.height || 1;
  if (processWidth > 1200 || processHeight > 1200) {
    const resizeRatio = Math.min(1200 / processWidth, 1200 / processHeight);
    processWidth = Math.max(1, Math.round(processWidth * resizeRatio));
    processHeight = Math.max(1, Math.round(processHeight * resizeRatio));
  }

  const [normalizedLuma, normalizedSobelPixels, rgb128Pixels, elaBundle] = await Promise.all([
    sharp(buffer).resize(32, 32, { fit: 'fill' }).grayscale().raw().toBuffer(),
    sharp(buffer).resize(256, 256, { fit: 'fill' }).ensureAlpha().raw().toBuffer(),
    sharp(buffer).resize(128, 128, { fit: 'fill', kernel: 'nearest' }).removeAlpha().raw().toBuffer(),
    generateElaHeatmapAndCompression(buffer, processWidth, processHeight)
  ]);

  const { elaResults, heatmapBase64, doubleCompression } = elaBundle;

  // Color frequency flatness check (excludes extreme shadows/highlights).
  // Never auto-bypass solely based on filename to avoid trivial renaming evasion.
  const freqMap = new Map();
  const totalPixels = 128 * 128;
  for (let i = 0; i < rgb128Pixels.length; i += 3) {
    const r = rgb128Pixels[i];
    const g = rgb128Pixels[i + 1];
    const b = rgb128Pixels[i + 2];
    if ((r < 16 && g < 16 && b < 16) || (r > 240 && g > 240 && b > 240)) continue;
    const key = (r << 16) | (g << 8) | b;
    freqMap.set(key, (freqMap.get(key) || 0) + 1);
  }

  const sortedFreqs = [...freqMap.entries()].sort((a, b) => b[1] - a[1]);
  let top5Sum = 0;
  for (let i = 0; i < Math.min(5, sortedFreqs.length); i++) {
    top5Sum += sortedFreqs[i][1];
  }
  const top5Ratio = top5Sum / totalPixels;

  const fnLower = String(originalName || '').toLowerCase();
  const hasScreenshotFilename = /(?:screenshot|screen[_-]shot|capture)/.test(fnLower);
  const isScreenshot = top5Ratio > 0.05 && pngPromptScan.aiChunkScore === 0;

  // Deterministic seed derived from image dimensions & constant salt
  const baseSeed = ((metadata.width || 0) * 73856093) ^ ((metadata.height || 0) * 19349663) ^ 0x5F3759DF;
  const prnuMap = analyzePRNUNoiseMap(normalizedSobelPixels, 256, 256, createSeededRng(baseSeed + 1));
  const freqResults = analyzeFrequencySpectrum(normalizedLuma);
  const cloneResults = detectCloneCopyMove(rgb128Pixels);
  const edgeScore = detectEdgeArtifacts(normalizedSobelPixels, 256, 256, createSeededRng(baseSeed + 2));
  const boundarySharpnessScore = analyzeEdgeBoundaries(normalizedSobelPixels, 256, 256, createSeededRng(baseSeed + 3));
  const medianResiduals = analyzeMedianFilterBlurResiduals(normalizedSobelPixels, 256, 256, createSeededRng(baseSeed + 4));

  let leftLightSum = 0, rightLightSum = 0;
  for (let x = 0; x < 32; x++) {
    for (let y = 0; y < 32; y++) {
      const val = normalizedLuma[x * 32 + y];
      if (y < 16) leftLightSum += val;
      else rightLightSum += val;
    }
  }
  const lightingInconsistency = Math.min(100, Math.round(Math.abs(leftLightSum - rightLightSum) / 250));

  // Compare horizontal neighbors strictly within each row (128 * 127 = 16,256 pairs)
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

  const quantizationTables = extractQuantizationTables(buffer);

  let finalProbability = 10;
  let verdict = 'Likely Human / Camera Photo';
  let isUniformSmoothingFlag = false;

  if (elaResults.elaMetrics && !elaResults.elaMetrics.error) {
    const avgDiff = elaResults.elaMetrics.averagePixelDiff;
    const sd = elaResults.elaMetrics.noiseSd;
    if (avgDiff < 0.9 && sd < 0.65) isUniformSmoothingFlag = true;
  }

  let hasLosslessDenoisingSignature = false;
  if (quantizationTables.length > 0 && quantizationTables[0].matrix?.length === 64) {
    const sumVals = quantizationTables[0].matrix.reduce((a, b) => a + b, 0);
    if (sumVals < 220 && isUniformSmoothingFlag) hasLosslessDenoisingSignature = true;
  }

  if (isScreenshot) {
    finalProbability = 0;
    verdict = 'Digital Graphic / Web Screenshot';
  } else {
    let rawWeightedScore = 0;

    if (pngPromptScan.aiChunkScore > 0) {
      rawWeightedScore += pngPromptScan.aiChunkScore;
    }

    if (elaResults.elaMetrics && !elaResults.elaMetrics.error) {
      const avgDiff = elaResults.elaMetrics.averagePixelDiff;
      const sd = elaResults.elaMetrics.noiseSd;
      if (avgDiff < 0.9 && sd < 0.65) rawWeightedScore += 50;
      else if (avgDiff > 7.5 || sd > 3.8) rawWeightedScore += 45;
    }

    if (editSignatures.editScore > 0) rawWeightedScore += 55;
    if (prnuMap.isPrnuInconsistent) rawWeightedScore += 35;
    if (cloneResults.isCloneDetected) rawWeightedScore += 45;
    if (boundarySharpnessScore > 50) rawWeightedScore += 30;
    if (lightingInconsistency > 45) rawWeightedScore += 20;
    if (colorGradientAnomalyScore > 40) rawWeightedScore += 25;
    if (doubleCompression.isDoubleCompressed) rawWeightedScore += 35;
    if (medianResiduals.isMedianBlurred) rawWeightedScore += 25;

    finalProbability = Math.round(Math.min(99, Math.max(5, rawWeightedScore)));

    if (finalProbability > 72) {
      if (pngPromptScan.aiChunkScore > 0 || provenanceInfo.hasSynthId) {
        verdict = 'Likely AI-Generated';
      } else if (
        editSignatures.editScore > 0 ||
        cloneResults.isCloneDetected ||
        colorGradientAnomalyScore > 45 ||
        doubleCompression.isDoubleCompressed
      ) {
        verdict = 'Likely Software Modified / Spliced';
      } else {
        verdict = 'Likely AI-Generated';
      }
    } else if (finalProbability > 40) {
      verdict = 'Mixed / Suspect / Spliced';
    }
  }

  const confusions = [];
  if (isScreenshot) {
    confusions.push({
      metric: 'Digital Interface vs Camera Shot',
      conflict: 'High concentration of flat midtone colors matches digital UI/vector surfaces rather than natural lighting.',
      resolution: 'Digital graphic classification active; photographic noise heuristics are muted to avoid false positives.'
    });
  } else {
    if (elaResults.elaMetrics?.averagePixelDiff > 7.5 && editSignatures.editScore === 0) {
      confusions.push({
        metric: 'Splicing vs Metadata Cleanliness',
        conflict: 'High error level (ELA) boundaries suggest localized changes, while EXIF lacks an editor tag.',
        resolution: 'The image may have been edited or re-saved by a tool or platform that strips EXIF headers.'
      });
    }
    if (isUniformSmoothingFlag && editSignatures.editScore === 0 && !hasLosslessDenoisingSignature) {
      confusions.push({
        metric: 'Uniform Smoothing vs Empty Metadata',
        conflict: 'The pixel grid is unusually smooth with no generative software headers.',
        resolution: 'The asset may be AI-generated or heavily denoised and re-saved without creator tags.'
      });
    }
    if (prnuMap.isPrnuInconsistent && elaResults.elaMetrics?.averagePixelDiff < 1.5) {
      confusions.push({
        metric: 'Noise Mismatch vs High JPEG Quality',
        conflict: 'Block noise variance is inconsistent even though overall ELA difference is low.',
        resolution: 'High-quality re-encoding can mask ELA differences while preserving localized noise mismatches.'
      });
    }
    if (lightingInconsistency > 45 && edgeScore < 30) {
      confusions.push({
        metric: 'Lighting Geometry vs Smooth Boundaries',
        conflict: 'Global luminance is asymmetrical while sampled edge gradients remain smooth.',
        resolution: 'Directional natural light or feathered compositing can both cause asymmetrical luminance.'
      });
    }
    if (doubleCompression.isDoubleCompressed && editSignatures.editScore === 0) {
      confusions.push({
        metric: 'Double Compression vs No Editor Header',
        conflict: 'Multi-quality ELA ratio suggests JPEG re-compression without EXIF software tags.',
        resolution: 'Re-uploading or editing via tools that strip metadata produces double compression signatures.'
      });
    }
  }

  const allTraces = [
    ...pngPromptScan.traces,
    ...editSignatures.traces,
    ...provenanceInfo.provenanceTraces
  ];

  const detailedStepStates = [
    { step: 1, label: 'Image Decode and Input', status: 'Completed' },
    {
      step: 2,
      label: 'Digital Signature (EXIF & PNG Chunks) Scan',
      status: pngPromptScan.traces.length > 0
        ? 'AI Prompt Found'
        : (editSignatures.traces.length > 0 ? 'Editor Found' : (provenanceInfo.provenanceTraces.length > 0 ? 'Marker Found' : 'Clean'))
    },
    { step: 3, label: 'Error Level Analysis (ELA)', status: elaResults.elaMetrics?.averagePixelDiff > 7.5 ? 'Anomalous' : 'Completed' },
    { step: 4, label: 'Pixel Noise Variance Mapping', status: prnuMap.isPrnuInconsistent ? 'Inconsistent' : 'Uniform' },
    { step: 5, label: 'Clone Blending Check (Copy-Move)', status: cloneResults.isCloneDetected ? 'Clone Found' : 'Clean' },
    { step: 6, label: 'Edge and Boundary Analysis', status: boundarySharpnessScore > 50 ? 'Spliced Edge' : 'Completed' },
    { step: 7, label: 'Lighting and Shadow Consistency', status: lightingInconsistency > 45 ? 'Inconsistent' : 'Symmetric' },
    { step: 8, label: 'Color Gradient Filter', status: colorGradientAnomalyScore > 40 ? 'Anomaly Found' : 'Completed' },
    { step: 9, label: 'Probability Scoring (Heuristic Fusion)', status: 'Completed' },
    { step: 10, label: 'Visual Heatmap Output', status: heatmapBase64 ? 'Generated' : 'Unavailable' }
  ];

  return {
    aiProbability: finalProbability,
    confidence: Math.min(98, Math.max(50, Math.round(85 + ((metadata.width || 0) > 800 ? 5 : 0)))),
    verdict,
    imageInfo: {
      format: metadata.format,
      width: metadata.width,
      height: metadata.height,
      space: metadata.space,
      isScreenshot,
      hasScreenshotFilename
    },
    metadataAnalysis: {
      tracesFound: allTraces,
      provenanceSignatures: provenanceInfo.provenanceTraces,
      rawChunksParsed: pngChunks.length,
      quantizationTables
    },
    rawMetadata: {
      format: metadata.format ?? null,
      width: metadata.width ?? null,
      height: metadata.height ?? null,
      space: metadata.space ?? null,
      channels: metadata.channels ?? null,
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
      doubleCompressionRatio: doubleCompression.ratio,
      medianBlurRatio: medianResiduals.blurRatio
    },
    detailedStepStates,
    confusions,
    ela: elaResults,
    heatmap: heatmapBase64
  };
}
