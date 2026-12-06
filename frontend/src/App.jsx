import React, { useState, useEffect } from 'react';
import FileDropzone from './components/UI/FileDropzone';
import Gauge from './components/UI/Gauge';
import ScanResultsPage from './components/ScanResultsPage';
import Settings from './components/Settings';
import { apiUrl } from './config';

// Client-side Forensic Services (used in browser standalone mode / fallback)
import { extractTextFromFile } from './services/documentParser';
import { processTextIntoBlocks } from './services/textPipeline';
import { classifyBlocks, calculateSimilarityIndex } from './services/aiInferenceEngine';
import { analyzeTextLocally } from './services/textDetector';
import { auditTextWithAI, auditImageWithAI, auditAudioWithAI } from './services/openRouterService';
import { analyzeImage } from './services/imageDetector';
import { analyzeAudio } from './services/audioDetector';
import { findScanByHash, saveScanResult } from './services/database';

function computeVerdict(index) {
  if (index >= 70) return 'Likely AI-Generated';
  if (index >= 40) return 'Mixed / Suspect';
  return 'Likely Human';
}

async function computeCacheKey({ text, proMode, fastCheck, excludeQuotes, excludeReferences, excludeShort }) {
  const payload = JSON.stringify({
    v: 2,
    text,
    proMode: Boolean(proMode),
    fastCheck: Boolean(fastCheck),
    excludeQuotes: Boolean(excludeQuotes),
    excludeReferences: Boolean(excludeReferences),
    excludeShort: Boolean(excludeShort)
  });
  const hashBuffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(hashBuffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function renderMarkdown(text) {
  if (!text) return null;
  return text.split('\n').map((line, idx) => {
    const trimmed = line.trim();
    if (!trimmed) return <div key={idx} style={{ height: '8px' }} />;
    if (trimmed.startsWith('## ')) {
      return <h4 key={idx} style={{ color: '#fff', margin: '12px 0 6px 0', fontSize: '1rem', fontWeight: 700 }}>{trimmed.replace('## ', '')}</h4>;
    }
    if (trimmed.startsWith('# ')) {
      return <h3 key={idx} style={{ color: '#fff', margin: '12px 0 6px 0', fontSize: '1.1rem', fontWeight: 800 }}>{trimmed.replace('# ', '')}</h3>;
    }
    const parts = trimmed.split(/(\*\*.*?\*\*)/g);
    return (
      <p key={idx} style={{ margin: '4px 0', fontSize: '0.9rem', lineHeight: '1.6', color: 'var(--text-secondary)' }}>
        {parts.map((part, i) => {
          if (part.startsWith('**') && part.endsWith('**')) {
            return <strong key={i} style={{ color: 'var(--accent-cyan)' }}>{part.slice(2, -2)}</strong>;
          }
          return part;
        })}
      </p>
    );
  });
}

export default function App() {
  const [currentTab, setCurrentTab] = useState('scan'); // 'scan' | 'settings'
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState(null);
  const [result, setResult] = useState(null);
  const [fileType, setFileType] = useState(null);
  const [selectedFile, setSelectedFile] = useState(null);
  const [previewUrl, setPreviewUrl] = useState(null);

  const [elaOpacity, setElaOpacity] = useState(0.5);
  const [inputMode, setInputMode] = useState('file');
  const [rawText, setRawText] = useState('');
  const [proMode, setProMode] = useState(false);
  const [fastCheck, setFastCheck] = useState(false);
  const [scanProgress, setScanProgress] = useState(null);
  const [scanResult, setScanResult] = useState(null);

  const [backendInfo, setBackendInfo] = useState({
    checked: false,
    connected: false,
    hasOpenRouterKey: false
  });

  const [settings, setSettings] = useState({
    defaultThreshold: 50,
    excludeQuotes: true,
    excludeReferences: true,
    excludeShort: true
  });

  // Detect whether the Express backend API is reachable (via Vite proxy or VITE_BACKEND_URL)
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    fetch(apiUrl('/api/health'), { signal: controller.signal })
      .then(async (resp) => {
        if (!resp.ok) throw new Error('unhealthy');
        const data = await resp.json();
        setBackendInfo({
          checked: true,
          connected: data?.status === 'ok',
          hasOpenRouterKey: Boolean(data?.hasOpenRouterKey)
        });
      })
      .catch(() => {
        setBackendInfo({ checked: true, connected: false, hasOpenRouterKey: false });
      })
      .finally(() => clearTimeout(timer));

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, []);

  // Manage Object URL lifecycle cleanly so moving the ELA slider never leaks memory
  useEffect(() => {
    if (!(selectedFile instanceof File) || fileType !== 'image') {
      setPreviewUrl(null);
      return undefined;
    }
    const url = URL.createObjectURL(selectedFile);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [selectedFile, fileType]);

  const runClientTextScan = async ({ text, fileName, mimeType, pdfBlocks = null }) => {
    if (!text || text.trim().length === 0) {
      throw new Error('Extracted text content is empty.');
    }

    const cacheKey = await computeCacheKey({
      text,
      proMode,
      fastCheck,
      excludeQuotes: settings.excludeQuotes,
      excludeReferences: settings.excludeReferences,
      excludeShort: settings.excludeShort
    });

    const cachedScan = findScanByHash(cacheKey);
    if (cachedScan?.result_json) {
      const parsed = JSON.parse(cachedScan.result_json);
      parsed.cached = true;
      parsed.fileName = fileName;
      parsed.verdict = parsed.verdict || computeVerdict(parsed.aiSimilarityIndex || 0);
      return parsed;
    }

    setScanProgress({ stage: 'extracting', percent: 15, message: 'Preprocessing text blocks...' });
    const processed = processTextIntoBlocks(text, {
      excludeQuotes: settings.excludeQuotes,
      excludeReferences: settings.excludeReferences,
      excludeShort: settings.excludeShort,
      pdfBlocks
    });

    const scoredBlocks = await classifyBlocks(processed.blocks, proMode, fastCheck, (p) => {
      setScanProgress({
        stage: 'inference',
        percent: 25 + Math.round((p.percent || 0) * 0.6),
        message: `Classifying block ${p.current} of ${p.total}...`
      });
    });

    const similarity = calculateSimilarityIndex(scoredBlocks);
    setScanProgress({ stage: 'audit', percent: 88, message: 'Computing linguistic metrics...' });
    const localMetrics = analyzeTextLocally(text);

    let explanation = null;
    if (!fastCheck) {
      setScanProgress({ stage: 'audit', percent: 94, message: 'Requesting AI Deep Audit explanation...' });
      explanation = await auditTextWithAI(
        text,
        { ...localMetrics, aiProbability: similarity },
        proMode
      );
    }

    const finalResult = {
      scanId: `scan_${crypto.randomUUID ? crypto.randomUUID().slice(0, 12) : Math.random().toString(36).slice(2, 11)}`,
      fileName,
      fileType: mimeType,
      fileHashSha256: cacheKey,
      aiSimilarityIndex: similarity,
      verdict: computeVerdict(similarity),
      blocks: scoredBlocks,
      totalBlocks: processed.totalBlocks,
      flaggedBlocks: scoredBlocks.filter(
        b => !b.exclude && b.aiProbability !== null && b.aiProbability >= settings.defaultThreshold
      ).length,
      excludedBlocks: processed.excludedBlocks,
      totalWords: processed.totalWords,
      aiAuditExplanation: explanation,
      cached: false,
      proMode,
      fastCheck,
      sourceMode: 'client',
      timestamp: new Date().toISOString()
    };

    setScanProgress({ stage: 'saving', percent: 98, message: 'Caching scan result...' });
    saveScanResult(finalResult);
    return finalResult;
  };

  const handleFileSelected = async (file) => {
    setErrorMsg(null);
    if (!file) {
      setResult(null);
      setFileType(null);
      setSelectedFile(null);
      return;
    }

    setSelectedFile(file);
    setLoading(true);
    setResult(null);
    setScanResult(null);

    const mime = file.type || '';
    const lowerName = (file.name || '').toLowerCase();

    if (mime.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(lowerName)) {
      setFileType('image');
      setScanProgress({ stage: 'parsing', percent: 35, message: `Analyzing image ${file.name}...` });
      try {
        let imageResult = null;
        if (backendInfo.connected) {
          const formData = new FormData();
          formData.append('file', file);
          formData.append('proMode', String(proMode));
          formData.append('fastCheck', String(fastCheck));
          const resp = await fetch(apiUrl('/api/detect/image'), { method: 'POST', body: formData });
          if (resp.ok) {
            imageResult = { ...(await resp.json()), sourceMode: 'backend' };
          }
        }
        if (!imageResult) {
          imageResult = await analyzeImage(file);
          imageResult.sourceMode = 'client';
          if (!fastCheck) {
            setScanProgress({ stage: 'audit', percent: 85, message: 'Running OpenRouter image audit...' });
            imageResult.aiAuditExplanation = await auditImageWithAI(imageResult, proMode);
          }
        }
        setResult(imageResult);
      } catch (err) {
        setErrorMsg(`Image forensic scan failed: ${err.message}`);
        setFileType(null);
        setSelectedFile(null);
      } finally {
        setLoading(false);
        setScanProgress(null);
      }
    } else if (mime.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|flac|webm)$/i.test(lowerName)) {
      setFileType('audio');
      setScanProgress({ stage: 'parsing', percent: 35, message: `Analyzing audio ${file.name}...` });
      try {
        let audioResult = null;
        if (backendInfo.connected) {
          const formData = new FormData();
          formData.append('file', file);
          formData.append('proMode', String(proMode));
          formData.append('fastCheck', String(fastCheck));
          const resp = await fetch(apiUrl('/api/detect/audio'), { method: 'POST', body: formData });
          if (resp.ok) {
            audioResult = { ...(await resp.json()), sourceMode: 'backend' };
          }
        }
        if (!audioResult) {
          audioResult = await analyzeAudio(file);
          audioResult.sourceMode = 'client';
          if (!fastCheck) {
            setScanProgress({ stage: 'audit', percent: 85, message: 'Running OpenRouter audio audit...' });
            audioResult.aiAuditExplanation = await auditAudioWithAI(audioResult, proMode);
          }
        }
        setResult(audioResult);
      } catch (err) {
        setErrorMsg(`Audio forensic scan failed: ${err.message}`);
        setFileType(null);
        setSelectedFile(null);
      } finally {
        setLoading(false);
        setScanProgress(null);
      }
    } else {
      setFileType('scan');
      setScanProgress({ stage: 'parsing', percent: 8, message: `Parsing ${file.name}...` });
      try {
        let finalResult = null;
        if (backendInfo.connected) {
          const formData = new FormData();
          formData.append('file', file);
          formData.append('proMode', String(proMode));
          formData.append('fastCheck', String(fastCheck));
          formData.append('excludeQuotes', String(settings.excludeQuotes));
          formData.append('excludeReferences', String(settings.excludeReferences));
          formData.append('excludeShort', String(settings.excludeShort));
          const resp = await fetch(apiUrl('/api/scan'), { method: 'POST', body: formData });
          if (resp.ok) {
            finalResult = { ...(await resp.json()), sourceMode: 'backend' };
          } else if (resp.status === 400 || resp.status === 413) {
            const errData = await resp.json().catch(() => ({}));
            throw new Error(errData.error || `Server rejected file (${resp.status})`);
          }
        }
        if (!finalResult) {
          const { text, pdfBlocks } = await extractTextFromFile(file);
          finalResult = await runClientTextScan({
            text,
            fileName: file.name,
            mimeType: file.type || 'text/plain',
            pdfBlocks
          });
        }
        setScanResult(finalResult);
      } catch (err) {
        setErrorMsg(`Forensic scan failed: ${err.message}`);
        setScanResult(null);
        setFileType(null);
        setSelectedFile(null);
      } finally {
        setLoading(false);
        setScanProgress(null);
      }
    }
  };

  const handleTextSubmit = async () => {
    if (!rawText.trim()) return;
    setErrorMsg(null);
    setLoading(true);
    setResult(null);
    setScanResult(null);
    setScanProgress({ stage: 'parsing', percent: 8, message: 'Processing text...' });
    setFileType('scan');
    setSelectedFile({ name: 'Raw Text Input' });

    try {
      let finalResult = null;
      if (backendInfo.connected) {
        const resp = await fetch(apiUrl('/api/scan'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: rawText,
            proMode,
            fastCheck,
            excludeQuotes: settings.excludeQuotes,
            excludeReferences: settings.excludeReferences,
            excludeShort: settings.excludeShort
          })
        });
        if (resp.ok) {
          finalResult = { ...(await resp.json()), sourceMode: 'backend' };
        } else if (resp.status === 400 || resp.status === 413) {
          const errData = await resp.json().catch(() => ({}));
          throw new Error(errData.error || `Server rejected request (${resp.status})`);
        }
      }
      if (!finalResult) {
        finalResult = await runClientTextScan({
          text: rawText,
          fileName: 'Raw Text Input',
          mimeType: 'text/plain'
        });
      }
      setScanResult(finalResult);
    } catch (err) {
      setErrorMsg(`Forensic scan failed: ${err.message}`);
      setScanResult(null);
      setFileType(null);
    } finally {
      setLoading(false);
      setScanProgress(null);
    }
  };

  const handleReset = () => {
    setErrorMsg(null);
    setResult(null);
    setScanResult(null);
    setScanProgress(null);
    setFileType(null);
    setSelectedFile(null);
    setRawText('');
    setFastCheck(false);
    setProMode(false);
  };

  return (
    <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', width: '100%', background: '#000' }}>

      {/* Header */}
      <header className="glass-panel" style={{
        position: 'sticky',
        top: 0,
        zIndex: 1000,
        height: 'var(--header-height)',
        borderRadius: 0,
        borderLeft: 'none',
        borderRight: 'none',
        borderTop: 'none',
        padding: '0 24px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        background: 'rgba(9, 9, 11, 0.85)',
        backdropFilter: 'blur(20px) saturate(180%)',
        WebkitBackdropFilter: 'blur(20px) saturate(180%)'
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <div style={{ display: 'flex', gap: '6px' }}>
            <span style={{ width: '12px', height: '12px', borderRadius: '50%', background: '#ff5f56', display: 'inline-block' }} />
            <span style={{ width: '12px', height: '12px', borderRadius: '50%', background: '#ffbd2e', display: 'inline-block' }} />
            <span style={{ width: '12px', height: '12px', borderRadius: '50%', background: '#27c93f', display: 'inline-block' }} />
          </div>
          <span style={{ fontSize: '0.9rem', fontWeight: 600, color: '#fff', marginLeft: '12px', letterSpacing: '-0.01em' }}>
            OmniDetect AI Auditor
          </span>
        </div>

        <div style={{ display: 'flex', gap: '12px', alignItems: 'center' }}>
          <button
            onClick={() => { setCurrentTab('scan'); handleReset(); }}
            style={{
              background: currentTab === 'scan' ? 'rgba(255,255,255,0.08)' : 'transparent',
              border: 'none',
              borderRadius: '6px',
              color: currentTab === 'scan' ? '#fff' : 'var(--text-secondary)',
              fontSize: '0.85rem',
              fontWeight: 600,
              padding: '6px 14px',
              cursor: 'pointer',
              transition: 'all 0.2s'
            }}
          >
            Scanner
          </button>
          <button
            onClick={() => setCurrentTab('settings')}
            style={{
              background: currentTab === 'settings' ? 'rgba(255,255,255,0.08)' : 'transparent',
              border: 'none',
              borderRadius: '6px',
              color: currentTab === 'settings' ? '#fff' : 'var(--text-secondary)',
              fontSize: '0.85rem',
              fontWeight: 600,
              padding: '6px 14px',
              cursor: 'pointer',
              transition: 'all 0.2s'
            }}
          >
            Settings
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <span style={{
            width: '8px',
            height: '8px',
            borderRadius: '50%',
            background: backendInfo.connected ? 'var(--color-human)' : 'var(--accent-cyan)',
            display: 'inline-block',
            boxShadow: `0 0 8px ${backendInfo.connected ? 'var(--color-human)' : 'var(--accent-cyan)'}`
          }} />
          <span style={{ fontSize: '0.75rem', fontWeight: 500, color: 'var(--text-secondary)' }}>
            {backendInfo.connected ? 'Backend Proxy Active' : 'Browser Standalone Mode'}
          </span>
        </div>
      </header>

      {/* Main Content */}
      <main style={{
        flexGrow: 1,
        maxWidth: (scanResult || result) ? '1200px' : '1000px',
        width: '100%',
        margin: '0 auto',
        padding: '30px 16px',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        gap: '16px',
        transition: 'max-width 0.3s'
      }}>
        {errorMsg && (
          <div style={{
            padding: '12px 16px',
            borderRadius: '10px',
            background: 'rgba(255, 69, 58, 0.12)',
            border: '1px solid rgba(255, 69, 58, 0.3)',
            color: 'var(--color-ai)',
            fontSize: '0.85rem',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '12px'
          }}>
            <span>{errorMsg}</span>
            <button
              onClick={() => setErrorMsg(null)}
              aria-label="Dismiss error"
              style={{ background: 'none', border: 'none', color: 'inherit', fontSize: '1.1rem', cursor: 'pointer' }}
            >
              ×
            </button>
          </div>
        )}

        {currentTab === 'settings' ? (
          <Settings settings={settings} setSettings={setSettings} backendInfo={backendInfo} />
        ) : (
          <>
            {loading && (() => {
              const displayPercent = scanProgress?.percent ?? 0;
              const displayMessage = scanProgress?.message || 'Processing asset...';
              const displayStage = scanProgress?.stage || 'parsing';
              const stageOrder = ['parsing', 'extracting', 'inference', 'audit', 'saving', 'complete'];
              const currentIdx = stageOrder.indexOf(displayStage);

              return (
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '24px', padding: '60px 20px', maxWidth: '500px', margin: '0 auto', width: '100%' }}>
                  <div style={{
                    width: '60px', height: '60px',
                    border: '3px solid rgba(255,255,255,0.08)',
                    borderTopColor: 'var(--accent-cyan)',
                    borderRadius: '50%',
                    animation: 'spin 0.9s infinite linear',
                    display: 'flex', alignItems: 'center', justifyContent: 'center'
                  }} />

                  <div style={{ fontSize: '3rem', fontWeight: 800, fontFamily: 'var(--font-mono)', color: 'var(--accent-cyan)', lineHeight: 1 }}>
                    {displayPercent}%
                  </div>

                  <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)', textAlign: 'center' }}>
                    {displayMessage}
                  </p>

                  <div style={{ width: '100%', height: '8px', borderRadius: '4px', background: 'rgba(255,255,255,0.06)', overflow: 'hidden' }}>
                    <div style={{
                      width: `${displayPercent}%`,
                      height: '100%',
                      borderRadius: '4px',
                      background: 'linear-gradient(90deg, var(--accent-cyan), #6366f1, #a855f7)',
                      transition: 'width 0.4s cubic-bezier(0.4, 0, 0.2, 1)',
                      boxShadow: '0 0 16px rgba(0, 200, 255, 0.5)'
                    }} />
                  </div>

                  <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: '8px' }}>
                    {stageOrder.map((stage, idx) => {
                      const isDone = currentIdx > idx;
                      const isCurrent = currentIdx === idx;
                      return (
                        <span key={stage} style={{
                          fontSize: '0.7rem', fontWeight: 600, padding: '3px 10px',
                          borderRadius: '6px',
                          background: isDone ? 'rgba(48,209,88,0.15)' : isCurrent ? 'rgba(0,200,255,0.15)' : 'rgba(255,255,255,0.04)',
                          color: isDone ? 'var(--color-human)' : isCurrent ? 'var(--accent-cyan)' : 'var(--text-secondary)',
                          border: `1px solid ${isDone ? 'rgba(48,209,88,0.3)' : isCurrent ? 'rgba(0,200,255,0.3)' : 'var(--border-glass)'}`,
                          textTransform: 'capitalize'
                        }}>
                          {isDone ? '✓ ' : isCurrent ? '● ' : ''}{stage}
                        </span>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            {!loading && !result && !scanResult && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '30px' }}>
                <div style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <h1 style={{ fontSize: '2.5rem', fontWeight: 800, background: 'linear-gradient(to right, #fff, var(--text-secondary))', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent', letterSpacing: '-0.04em' }}>
                    Verify AI-Generated Assets
                  </h1>
                  <p style={{ color: 'var(--text-secondary)', fontSize: '0.95rem', maxWidth: '620px', margin: '0 auto', lineHeight: '1.6' }}>
                    Drop an image, document (PDF/DOCX/TXT), or audio recording to inspect metadata signatures, compression heatmaps, and linguistic heuristics.
                  </p>
                </div>

                {/* Mode toggles */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
                  <div style={{ display: 'flex', gap: '8px', background: 'rgba(255,255,255,0.05)', padding: '4px', borderRadius: '8px', border: '1px solid var(--border-glass)' }}>
                    <button
                      onClick={() => setInputMode('file')}
                      style={{ background: inputMode === 'file' ? 'var(--accent-cyan)' : 'transparent', color: inputMode === 'file' ? '#000' : 'var(--text-secondary)', border: 'none', padding: '6px 16px', borderRadius: '6px', fontSize: '0.85rem', fontWeight: 600, cursor: 'pointer', transition: 'all 0.2s' }}
                    >
                      Upload File
                    </button>
                    <button
                      onClick={() => setInputMode('text')}
                      style={{ background: inputMode === 'text' ? 'var(--accent-cyan)' : 'transparent', color: inputMode === 'text' ? '#000' : 'var(--text-secondary)', border: 'none', padding: '6px 16px', borderRadius: '6px', fontSize: '0.85rem', fontWeight: 600, cursor: 'pointer', transition: 'all 0.2s' }}
                    >
                      Paste Text
                    </button>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span style={{ fontSize: '0.85rem', color: fastCheck ? 'var(--accent-cyan)' : 'var(--text-secondary)', fontWeight: fastCheck ? 700 : 500 }}>
                        Fast Check
                      </span>
                      <button
                        aria-label="Toggle Fast Check"
                        onClick={() => {
                          const next = !fastCheck;
                          setFastCheck(next);
                          if (next) setProMode(false);
                        }}
                        style={{ width: '40px', height: '22px', borderRadius: '12px', background: fastCheck ? 'var(--accent-cyan)' : 'rgba(255,255,255,0.1)', border: 'none', cursor: 'pointer', position: 'relative', transition: 'background 0.3s' }}
                      >
                        <div style={{ width: '16px', height: '16px', borderRadius: '50%', background: '#fff', position: 'absolute', top: '3px', left: fastCheck ? '21px' : '3px', transition: 'left 0.3s' }} />
                      </button>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span style={{ fontSize: '0.85rem', color: proMode ? 'var(--accent-cyan)' : 'var(--text-secondary)', fontWeight: proMode ? 700 : 500 }}>
                        Pro Deep Audit
                      </span>
                      <button
                        aria-label="Toggle Pro Deep Audit"
                        onClick={() => {
                          const next = !proMode;
                          setProMode(next);
                          if (next) setFastCheck(false);
                        }}
                        style={{ width: '40px', height: '22px', borderRadius: '12px', background: proMode ? 'var(--accent-cyan)' : 'rgba(255,255,255,0.1)', border: 'none', cursor: 'pointer', position: 'relative', transition: 'background 0.3s' }}
                      >
                        <div style={{ width: '16px', height: '16px', borderRadius: '50%', background: '#fff', position: 'absolute', top: '3px', left: proMode ? '21px' : '3px', transition: 'left 0.3s' }} />
                      </button>
                    </div>
                  </div>
                </div>

                {inputMode === 'file' ? (
                  <div className="glass-panel" style={{ padding: '24px' }}>
                    <FileDropzone
                      accept="image/*,audio/*,.pdf,.docx,.txt,.md"
                      onFileSelected={handleFileSelected}
                      title="Drop your asset here"
                      subtitle="Supports PNG, JPG, WEBP, PDF, DOCX, TXT, MP3, WAV, FLAC (Max 30MB)"
                    />
                  </div>
                ) : (
                  <div className="glass-panel" style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '15px' }}>
                    <textarea
                      value={rawText}
                      onChange={(e) => setRawText(e.target.value)}
                      placeholder="Paste your article, essay, or email text here to detect AI generation..."
                      style={{ width: '100%', minHeight: '180px', background: 'rgba(0,0,0,0.3)', border: '1px solid var(--border-glass)', borderRadius: '12px', padding: '16px', color: '#fff', fontSize: '0.95rem', fontFamily: 'inherit', resize: 'vertical', outline: 'none' }}
                    />
                    <button
                      onClick={handleTextSubmit}
                      disabled={!rawText.trim()}
                      className="btn btn-primary"
                      style={{ alignSelf: 'flex-end' }}
                    >
                      Scan Text
                    </button>
                  </div>
                )}

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '15px', marginTop: '10px' }}>
                  <div className="glass-panel" style={{ padding: '20px', display: 'flex', gap: '12px' }}>
                    <div>
                      <h4 style={{ fontSize: '0.9rem', fontWeight: 700 }}>Visual Forensics</h4>
                      <p style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '4px' }}>Deterministic JPEG ELA &amp; heatmaps, EXIF tags, PNG prompt chunks, Sobel edges, and copy-move checks.</p>
                    </div>
                  </div>
                  <div className="glass-panel" style={{ padding: '20px', display: 'flex', gap: '12px' }}>
                    <div>
                      <h4 style={{ fontSize: '0.9rem', fontWeight: 700 }}>Linguistic Scans</h4>
                      <p style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '4px' }}>Paragraph block analysis, burstiness &amp; entropy metrics, annotated PDF export, and OpenRouter/HF inference.</p>
                    </div>
                  </div>
                  <div className="glass-panel" style={{ padding: '20px', display: 'flex', gap: '12px' }}>
                    <div>
                      <h4 style={{ fontSize: '0.9rem', fontWeight: 700 }}>Acoustic Scans</h4>
                      <p style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '4px' }}>Word-boundary ID3/Vorbis/RIFF tag analysis for Suno, Udio, and ElevenLabs markers plus container profiling.</p>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Text/Document Results */}
            {!loading && scanResult && (
              <ScanResultsPage
                scanResult={scanResult}
                onReset={handleReset}
                originalFile={selectedFile}
                defaultFilters={settings}
              />
            )}

            {/* Image / Audio Forensics Results */}
            {!loading && result && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '24px', animation: 'fadeIn 0.3s ease' }}>
                <div className="detector-grid">
                  <div className="glass-panel" style={{ padding: '24px', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '20px' }}>
                    <div style={{ textAlign: 'center' }}>
                      <span style={{ fontSize: '0.7rem', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Verification Result</span>
                      <h2 style={{
                        fontSize: '1.4rem',
                        fontWeight: 800,
                        marginTop: '4px',
                        color: result.aiProbability >= 70 ? 'var(--color-ai)' : (result.aiProbability <= 40 ? 'var(--color-human)' : 'var(--color-mixed)')
                      }}>
                        {result.verdict}
                      </h2>
                    </div>

                    <Gauge value={result.aiProbability} size={150} strokeWidth={11} title="AI Probability" />

                    <button onClick={handleReset} className="btn btn-primary" style={{ width: '100%', marginTop: '10px' }}>
                      Verify Another File
                    </button>
                  </div>

                  <div className="glass-panel" style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '15px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--accent-cyan)', fontWeight: 700 }}>
                      <span style={{ fontSize: '1rem', letterSpacing: '-0.01em' }}>AI Deep Audit Summary</span>
                    </div>

                    {result.aiAuditExplanation ? (
                      <div style={{
                        background: 'rgba(10, 132, 255, 0.04)',
                        border: '1px solid rgba(10, 132, 255, 0.18)',
                        borderRadius: '12px',
                        padding: '16px',
                        flexGrow: 1,
                        overflowY: 'auto',
                        maxHeight: '360px'
                      }}>
                        {renderMarkdown(result.aiAuditExplanation)}
                      </div>
                    ) : (
                      <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                        {fastCheck
                          ? 'Deep audit explanation skipped because Fast Check is enabled.'
                          : 'No OpenRouter API key is configured. Add a server-side OPENROUTER_API_KEY (or load a tab session key in Settings) to generate narrative explanations.'}
                      </div>
                    )}

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', fontSize: '0.8rem', borderBottom: '1px solid var(--border-glass)', paddingBottom: '6px' }}>
                        <span style={{ color: 'var(--text-secondary)' }}>File Name:</span>
                        <span style={{ color: '#fff', fontWeight: 600, wordBreak: 'break-all', textAlign: 'right' }}>{selectedFile?.name}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem', borderBottom: '1px solid var(--border-glass)', paddingBottom: '6px' }}>
                        <span style={{ color: 'var(--text-secondary)' }}>File Size:</span>
                        <span style={{ color: '#fff' }}>{((selectedFile?.size || 0) / 1024 / 1024).toFixed(2)} MB</span>
                      </div>
                      {result.hashSha256 && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', fontSize: '0.75rem', borderBottom: '1px solid var(--border-glass)', paddingBottom: '6px' }}>
                          <span style={{ color: 'var(--text-secondary)', flexShrink: 0 }}>SHA-256:</span>
                          <code style={{ color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)', wordBreak: 'break-all', textAlign: 'right' }}>
                            {result.hashSha256}
                          </code>
                        </div>
                      )}
                      {result.imageInfo && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem', borderBottom: '1px solid var(--border-glass)', paddingBottom: '6px' }}>
                          <span style={{ color: 'var(--text-secondary)' }}>Resolution:</span>
                          <span style={{ color: '#fff' }}>{result.imageInfo.width}×{result.imageInfo.height} ({result.imageInfo.format})</span>
                        </div>
                      )}
                      {result.audioInfo && (
                        <>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem', borderBottom: '1px solid var(--border-glass)', paddingBottom: '6px' }}>
                            <span style={{ color: 'var(--text-secondary)' }}>Audio Profile:</span>
                            <span style={{ color: '#fff' }}>
                              {result.audioInfo.sampleRate ? `${result.audioInfo.sampleRate} Hz` : 'Unknown rate'}
                              {result.audioInfo.sampleRateNote ? ` (${result.audioInfo.sampleRateNote})` : ''}
                              {' • '}
                              {result.audioInfo.channels === 1 ? 'Mono' : result.audioInfo.channels === 2 ? 'Stereo' : (result.audioInfo.channels ? `${result.audioInfo.channels}ch` : 'Unknown ch')}
                              {' '}({result.audioInfo.format})
                            </span>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem', borderBottom: '1px solid var(--border-glass)', paddingBottom: '6px' }}>
                            <span style={{ color: 'var(--text-secondary)' }}>Bitrate / Duration:</span>
                            <span style={{ color: '#fff' }}>{result.audioInfo.bitrate} • {result.audioInfo.duration}</span>
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                {fileType === 'image' && (
                  <div className="glass-panel" style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
                    <h3 style={{ fontSize: '1.1rem', fontWeight: 700 }}>Visual Forensic Map &amp; Metadata</h3>

                    {result.ela?.elaBase64 && previewUrl && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                            Forensic Map Overlay ({Math.round(elaOpacity * 100)}%)
                          </span>
                          <input
                            type="range"
                            min="0"
                            max="1"
                            step="0.01"
                            value={elaOpacity}
                            onChange={(e) => setElaOpacity(parseFloat(e.target.value))}
                            style={{ width: '140px', cursor: 'pointer', accentColor: 'var(--accent-cyan)' }}
                          />
                        </div>
                        <div style={{ position: 'relative', width: '100%', background: '#050508', borderRadius: '8px', overflow: 'hidden', aspectRatio: '16/10' }}>
                          <img src={previewUrl} style={{ width: '100%', height: '100%', objectFit: 'contain', position: 'absolute' }} alt="Original uploaded asset" />
                          <img src={result.heatmap || result.ela.elaBase64} style={{ width: '100%', height: '100%', objectFit: 'contain', position: 'absolute', opacity: elaOpacity, mixBlendMode: 'screen' }} alt="Forensic heatmap overlay" />
                        </div>
                      </div>
                    )}

                    {result.metadataAnalysis?.tracesFound?.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                        <h4 style={{ fontSize: '0.9rem', fontWeight: 700, color: 'var(--text-secondary)' }}>Detected Metadata Traces</h4>
                        {result.metadataAnalysis.tracesFound.map((trace, idx) => (
                          <div key={idx} style={{
                            background: 'rgba(255,255,255,0.02)',
                            borderLeft: `3px solid ${trace.risk === 'Critical' ? 'var(--color-ai)' : trace.risk === 'Info' ? 'var(--accent-cyan)' : 'var(--color-mixed)'}`,
                            padding: '10px 14px',
                            borderRadius: '0 8px 8px 0',
                            fontSize: '0.85rem'
                          }}>
                            <strong>{trace.source}:</strong> {trace.desc}
                            {trace.detail && (
                              <code style={{ display: 'block', marginTop: '4px', fontSize: '0.75rem', color: 'var(--text-muted)', wordBreak: 'break-all' }}>
                                {trace.detail}
                              </code>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {result.detailedStepStates?.length > 0 && (
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '8px' }}>
                        {result.detailedStepStates.map((item) => {
                          const ok = ['Completed', 'Clean', 'Uniform', 'Symmetric', 'Generated'].includes(item.status);
                          return (
                            <div key={item.step} style={{
                              display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                              padding: '8px 12px', borderRadius: '8px',
                              background: 'rgba(255,255,255,0.02)', border: '1px solid var(--border-glass)',
                              fontSize: '0.75rem'
                            }}>
                              <span style={{ color: 'var(--text-secondary)' }}>{item.step}. {item.label}</span>
                              <span style={{ fontWeight: 700, color: ok ? 'var(--color-human)' : 'var(--color-mixed)' }}>{item.status}</span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {fileType === 'audio' && (
                  <div className="glass-panel" style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
                    <h3 style={{ fontSize: '1.1rem', fontWeight: 700 }}>Acoustic Metadata Header Traces</h3>
                    {result.metadataAnalysis?.tracesFound?.length > 0 ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                        {result.metadataAnalysis.tracesFound.map((trace, idx) => (
                          <div key={idx} style={{
                            background: 'rgba(255,255,255,0.02)',
                            borderLeft: `3px solid ${trace.risk === 'Critical' ? 'var(--color-ai)' : trace.risk === 'Low' ? 'var(--accent-cyan)' : 'var(--color-mixed)'}`,
                            padding: '10px 14px',
                            borderRadius: '0 8px 8px 0',
                            fontSize: '0.85rem'
                          }}>
                            <strong>{trace.tag}:</strong> {trace.desc} (Value: {trace.value})
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div style={{ padding: '14px', borderRadius: '8px', background: 'rgba(255,255,255,0.01)', border: '1px solid rgba(255,255,255,0.04)', color: 'var(--text-muted)', fontSize: '0.85rem', textAlign: 'center' }}>
                        No ID3, Vorbis, or RIFF synthetic generator signatures detected.
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </main>

      <footer style={{
        textAlign: 'center',
        padding: '20px',
        borderTop: '1px solid var(--border-glass)',
        fontSize: '0.75rem',
        color: 'var(--text-muted)'
      }}>
        OmniDetect AI Forensic Auditor • {backendInfo.connected ? 'Express Backend Proxy' : 'Browser Standalone Mode'}
      </footer>
    </div>
  );
}
