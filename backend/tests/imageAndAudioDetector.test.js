import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';

import { analyzeImage, parsePngChunks } from '../services/imageDetector.js';
import { analyzeAudio, normalizeMetadataComments } from '../services/audioDetector.js';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function injectPngTextChunk(pngBuffer, keyword, text) {
  const data = Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0]),
    Buffer.from(text, 'utf8')
  ]);
  const type = Buffer.from('tEXt', 'latin1');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([type, data])), 0);
  const chunk = Buffer.concat([len, type, data, crc]);

  // Insert right before the trailing 12-byte IEND chunk
  const iendIdx = pngBuffer.lastIndexOf(Buffer.from('IEND', 'latin1')) - 4;
  return Buffer.concat([pngBuffer.subarray(0, iendIdx), chunk, pngBuffer.subarray(iendIdx)]);
}

async function makeNoisyPngBuffer(width = 160, height = 160) {
  const raw = Buffer.alloc(width * height * 3);
  let state = 1234567;
  for (let i = 0; i < raw.length; i++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    raw[i] = (state >>> 24) & 0xff;
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

function makeWavBufferWithListInfo(infoComment = '') {
  const sampleRate = 44100;
  const channels = 2;
  const dataBytes = Buffer.alloc(4410 * channels * 2); // 0.1s silence

  let listChunk = Buffer.alloc(0);
  if (infoComment) {
    const strBuf = Buffer.from(infoComment + '\0', 'utf8');
    const pad = strBuf.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
    const icmt = Buffer.alloc(8);
    icmt.write('ICMT', 0, 'ascii');
    icmt.writeUInt32LE(strBuf.length, 4);
    const body = Buffer.concat([Buffer.from('INFO', 'ascii'), icmt, strBuf, pad]);
    const listHdr = Buffer.alloc(8);
    listHdr.write('LIST', 0, 'ascii');
    listHdr.writeUInt32LE(body.length, 4);
    listChunk = Buffer.concat([listHdr, body]);
  }

  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0, 'ascii');
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8); // PCM
  fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE(sampleRate * channels * 2, 16);
  fmt.writeUInt16LE(channels * 2, 20);
  fmt.writeUInt16LE(16, 22);

  const dataHdr = Buffer.alloc(8);
  dataHdr.write('data', 0, 'ascii');
  dataHdr.writeUInt32LE(dataBytes.length, 4);

  const payload = Buffer.concat([Buffer.from('WAVE', 'ascii'), fmt, listChunk, dataHdr, dataBytes]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(payload.length, 4);
  return Buffer.concat([riff, payload]);
}

describe('imageDetector', () => {
  it('produces identical deterministic results across repeated scans of the same image', async () => {
    const png = await makeNoisyPngBuffer();
    const first = await analyzeImage(png, 'camera_photo.png');
    const second = await analyzeImage(png, 'camera_photo.png');

    assert.equal(first.aiProbability, second.aiProbability);
    assert.deepEqual(first.geometryCheck, second.geometryCheck);
    assert.equal(first.hashSha256, second.hashSha256);
    assert.ok(first.rawMetadata);
    assert.equal(typeof first.metadataAnalysis.rawChunksParsed, 'number');
    assert.ok(Array.isArray(first.metadataAnalysis.provenanceSignatures));
    assert.ok(first.detailedStepStates.some(s => s.label.includes('Heuristic Fusion')));
  });

  it('flags Stable Diffusion PNG tEXt prompt chunk even when renamed screenshot_*.png', async () => {
    const basePng = await makeNoisyPngBuffer(128, 128);
    const tagged = injectPngTextChunk(
      basePng,
      'parameters',
      'cyberpunk skyline\nNegative prompt: blurry\nSteps: 30, Sampler: Euler a, CFG scale: 7'
    );

    const chunks = parsePngChunks(tagged);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].keyword, 'parameters');

    const res = await analyzeImage(tagged, 'screenshot_renamed_evasion.png');
    assert.equal(res.imageInfo.isScreenshot, false);
    assert.ok(res.aiProbability >= 80, `Expected >=80% for tagged AI PNG, got ${res.aiProbability}`);
    assert.ok(res.metadataAnalysis.tracesFound.some(t => t.source.includes('parameters')));
  });

  it('safely handles truncated/malformed PNG chunk lengths without throwing', () => {
    const malformed = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0xff, 0xff, 0xff, 0x7f, // bogus huge chunk length
      0x74, 0x45, 0x58, 0x74
    ]);
    assert.deepEqual(parsePngChunks(malformed), []);
  });
});

describe('audioDetector', () => {
  it('normalizes music-metadata v10/v11 IComment objects and legacy string arrays', () => {
    const result = normalizeMetadataComments([
      { text: 'Recorded at Abbey Studio' },
      'Plain string comment',
      { descriptor: 'note', text: '  Trimmed  ' },
      null,
      {}
    ]);
    assert.deepEqual(result, ['Recorded at Abbey Studio', 'Plain string comment', 'note: Trimmed']);
  });

  it('does not false-positive on "audio" or "studio", but catches "Udio" and "Suno"', async () => {
    const cleanWav = makeWavBufferWithListInfo('Clean studio audio recording from field microphone');
    const cleanRes = await analyzeAudio(cleanWav, 'audio/wav');
    assert.ok(
      cleanRes.aiProbability < 20,
      `Expected no false positive on "studio audio", got ${cleanRes.aiProbability}`
    );

    const udioWav = makeWavBufferWithListInfo('Generated with Udio.com model');
    const udioRes = await analyzeAudio(udioWav, 'audio/wav');
    assert.ok(udioRes.aiProbability >= 90, `Expected Udio detection, got ${udioRes.aiProbability}`);

    const sunoWav = makeWavBufferWithListInfo('Track created by Suno.ai v4');
    const sunoRes = await analyzeAudio(sunoWav, 'audio/wav');
    assert.ok(sunoRes.aiProbability >= 90, `Expected Suno detection, got ${sunoRes.aiProbability}`);
  });

  it('returns null sampleRate and channels when audio container cannot be parsed', async () => {
    const res = await analyzeAudio(Buffer.from('not-valid-audio-data'), 'audio/mpeg');
    assert.equal(res.audioInfo.sampleRate, null);
    assert.equal(res.audioInfo.channels, null);
  });
});
