import React, { useState, useMemo } from 'react';
import Gauge from './UI/Gauge';
import FilterPanel from './UI/FilterPanel';
import { apiUrl } from '../config';
import { humanizeTextWithAI } from '../services/openRouterService';
import { generateReport } from '../services/reportGenerator';
import { createHighlightedPdf } from '../services/pdfAnnotator';
import { analyzeTextLocally } from '../services/textDetector';
import { calculateSimilarityIndex, classifyBlockLocally } from '../services/aiInferenceEngine';

function renderMarkdown(text) {
  if (!text) return null;
  return text.split('\n').map((line, idx) => {
    const trimmed = line.trim();
    if (!trimmed) return <div key={idx} style={{ height: '6px' }} />;
    if (trimmed.startsWith('## ')) {
      return <h4 key={idx} style={{ color: '#fff', margin: '10px 0 4px 0', fontSize: '0.95rem', fontWeight: 700 }}>{trimmed.replace('## ', '')}</h4>;
    }
    if (trimmed.startsWith('# ')) {
      return <h3 key={idx} style={{ color: '#fff', margin: '10px 0 4px 0', fontSize: '1.05rem', fontWeight: 800 }}>{trimmed.replace('# ', '')}</h3>;
    }
    const parts = trimmed.split(/(\*\*.*?\*\*)/g);
    return (
      <p key={idx} style={{ margin: '3px 0', fontSize: '0.85rem', lineHeight: '1.6', color: 'var(--text-secondary)' }}>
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

function getProbColor(prob) {
  if (prob >= 70) return 'var(--color-ai)';
  if (prob >= 50) return 'var(--color-mixed)';
  return 'var(--color-human)';
}

function computeVerdict(index) {
  if (index >= 70) return 'Likely AI-Generated';
  if (index >= 40) return 'Mixed / Suspect';
  return 'Likely Human';
}

export default function ScanResultsPage({ scanResult, onReset, originalFile, defaultFilters }) {
  const [filters, setFilters] = useState({
    excludeQuotes: defaultFilters?.excludeQuotes ?? true,
    excludeReferences: defaultFilters?.excludeReferences ?? true,
    excludeShort: defaultFilters?.excludeShort ?? true,
    sensitivityThreshold: defaultFilters?.defaultThreshold ?? 50
  });

  const [humanizingIndex, setHumanizingIndex] = useState(null);
  const [humanizedResults, setHumanizedResults] = useState({});
  const [comparisonBlock, setComparisonBlock] = useState(null);
  const [isDownloadingReport, setIsDownloadingReport] = useState(false);
  const [isDownloadingPdf, setIsDownloadingPdf] = useState(false);
  const [actionError, setActionError] = useState(null);
  const [copiedId, setCopiedId] = useState(null);

  const {
    scanId,
    accessToken,
    fileName = 'Document',
    totalBlocks = 0,
    totalWords = 0,
    cached,
    proMode,
    sourceMode,
    pdfStatus,
    blocks = [],
    aiAuditExplanation
  } = scanResult;

  const isPdfFile = Boolean(
    originalFile &&
    typeof originalFile.arrayBuffer === 'function' &&
    (originalFile.type === 'application/pdf' || (originalFile.name || '').toLowerCase().endsWith('.pdf'))
  );

  // Dynamically apply filter toggles and compute local heuristic scores on-demand
  // when a user un-excludes a block that had not been scored during the initial pass.
  const visibleBlocks = useMemo(() => {
    return blocks.map(block => {
      let exclude = Boolean(block.exclude);
      let excludeReason = block.excludeReason;

      if (!filters.excludeQuotes && excludeReason === 'quote') {
        exclude = false;
        excludeReason = null;
      }
      if (!filters.excludeReferences && excludeReason === 'references') {
        exclude = false;
        excludeReason = null;
      }
      if (!filters.excludeShort && excludeReason === 'too_short') {
        exclude = false;
        excludeReason = null;
      }

      if (!exclude && (block.aiProbability === null || block.aiProbability === undefined)) {
        const local = classifyBlockLocally(block.text);
        return {
          ...block,
          exclude,
          excludeReason,
          aiProbability: local.aiProbability,
          source: 'local_heuristic_on_demand',
          model: local.model
        };
      }

      return { ...block, exclude, excludeReason };
    });
  }, [blocks, filters.excludeQuotes, filters.excludeReferences, filters.excludeShort]);

  const activeSimilarityIndex = useMemo(() => {
    const anyFilterChanged =
      !filters.excludeQuotes || !filters.excludeReferences || !filters.excludeShort;
    if (!anyFilterChanged && typeof scanResult.aiSimilarityIndex === 'number') {
      return scanResult.aiSimilarityIndex;
    }
    return calculateSimilarityIndex(visibleBlocks);
  }, [visibleBlocks, filters.excludeQuotes, filters.excludeReferences, filters.excludeShort, scanResult.aiSimilarityIndex]);

  const displayVerdict = computeVerdict(activeSimilarityIndex);

  const excludedCount = useMemo(
    () => visibleBlocks.filter(b => b.exclude).length,
    [visibleBlocks]
  );

  const flaggedVisible = useMemo(
    () => visibleBlocks.filter(
      b => !b.exclude && b.aiProbability !== null && b.aiProbability >= filters.sensitivityThreshold
    ),
    [visibleBlocks, filters.sensitivityThreshold]
  );

  const sortedFlagged = useMemo(
    () => [...flaggedVisible].sort((a, b) => (b.aiProbability || 0) - (a.aiProbability || 0)),
    [flaggedVisible]
  );

  const hasBboxHighlights = useMemo(
    () => flaggedVisible.some(b => b.bbox && b.bbox.x0 !== undefined),
    [flaggedVisible]
  );

  const triggerBlobDownload = (blob, downloadName) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = downloadName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleHumanize = async (block) => {
    setActionError(null);
    setHumanizingIndex(block.blockIndex);
    try {
      let data = null;
      if (sourceMode === 'backend') {
        const resp = await fetch(apiUrl('/api/humanize'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: block.text, proMode })
        });
        if (resp.ok) {
          data = await resp.json();
        }
      }
      if (!data) {
        data = await humanizeTextWithAI(block.text, proMode);
      }

      const localRecheck = typeof data.localAiProbability === 'number'
        ? data.localAiProbability
        : analyzeTextLocally(data.text).aiProbability;

      setHumanizedResults(prev => ({
        ...prev,
        [block.blockIndex]: { ...data, localAiProbability: localRecheck }
      }));
      setComparisonBlock(block);
    } catch (err) {
      setActionError(`Humanization failed: ${err.message}`);
    } finally {
      setHumanizingIndex(null);
    }
  };

  const downloadReport = async () => {
    setActionError(null);
    setIsDownloadingReport(true);
    const safeBase = fileName.replace(/\.[^/.]+$/, '') || 'scan';
    try {
      const payload = {
        ...scanResult,
        aiSimilarityIndex: activeSimilarityIndex,
        verdict: displayVerdict,
        blocks: visibleBlocks,
        flaggedBlocks: flaggedVisible.length,
        excludedBlocks: excludedCount
      };
      const pdfBytes = await generateReport(payload);
      triggerBlobDownload(new Blob([pdfBytes], { type: 'application/pdf' }), `${safeBase}_forensic_report.pdf`);
    } catch (err) {
      setActionError(`Failed to generate PDF report: ${err.message}`);
    } finally {
      setIsDownloadingReport(false);
    }
  };

  const downloadHighlightedPdf = async () => {
    setActionError(null);
    const safeBase = fileName.replace(/\.[^/.]+$/, '') || 'document';

    if (!isPdfFile && !(sourceMode === 'backend' && pdfStatus?.highlightedReady)) {
      setActionError('Highlighted PDF export is only available when scanning an uploaded PDF document.');
      return;
    }

    setIsDownloadingPdf(true);
    try {
      if (isPdfFile) {
        const arrayBuffer = await originalFile.arrayBuffer();
        const highlightedBytes = await createHighlightedPdf(arrayBuffer, visibleBlocks, {
          threshold: filters.sensitivityThreshold
        });
        triggerBlobDownload(new Blob([highlightedBytes], { type: 'application/pdf' }), `${safeBase}_highlighted.pdf`);
      } else if (sourceMode === 'backend' && scanId) {
        const headers = accessToken ? { 'X-Scan-Token': accessToken } : {};
        const resp = await fetch(apiUrl(`/api/scan/${encodeURIComponent(scanId)}/download/highlighted`), { headers });
        if (!resp.ok) {
          const errData = await resp.json().catch(() => ({}));
          throw new Error(errData.error || `HTTP ${resp.status}`);
        }
        const blob = await resp.blob();
        triggerBlobDownload(blob, `${safeBase}_highlighted.pdf`);
      }
    } catch (err) {
      setActionError(`Failed to annotate PDF: ${err.message}`);
    } finally {
      setIsDownloadingPdf(false);
    }
  };

  const handleCopyHumanized = async (blockIndex) => {
    const text = humanizedResults[blockIndex]?.text || '';
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(blockIndex);
      setTimeout(() => setCopiedId(null), 2000);
    } catch {
      setActionError('Could not copy to clipboard. Please select and copy the text manually.');
    }
  };

  const canDownloadHighlighted = isPdfFile || Boolean(sourceMode === 'backend' && pdfStatus?.highlightedReady);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', animation: 'fadeIn 0.3s ease' }}>

      {actionError && (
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
          <span>{actionError}</span>
          <button
            onClick={() => setActionError(null)}
            style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', fontSize: '1.1rem', lineHeight: 1 }}
            aria-label="Dismiss error"
          >
            ×
          </button>
        </div>
      )}

      {/* ════════ TOP BAR ════════ */}
      <div className="glass-panel" style={{
        padding: '20px 24px',
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '20px'
      }}>
        <Gauge value={Math.round(activeSimilarityIndex)} size={110} strokeWidth={10} title="AI Index" />

        <div style={{ flex: 1, minWidth: '200px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px', flexWrap: 'wrap' }}>
            <h2 style={{
              fontSize: '1.2rem', fontWeight: 800, margin: 0,
              color: activeSimilarityIndex >= 70 ? 'var(--color-ai)' : (activeSimilarityIndex >= 40 ? 'var(--color-mixed)' : 'var(--color-human)')
            }}>
              {displayVerdict}
            </h2>
            {cached && (
              <span style={{
                fontSize: '0.65rem', fontWeight: 600, padding: '2px 8px',
                borderRadius: '6px', background: 'rgba(99, 102, 241, 0.2)',
                color: '#818cf8', border: '1px solid rgba(99, 102, 241, 0.3)'
              }}>CACHED</span>
            )}
            {proMode && (
              <span style={{
                fontSize: '0.65rem', fontWeight: 600, padding: '2px 8px',
                borderRadius: '6px', background: 'rgba(0, 200, 255, 0.15)',
                color: 'var(--accent-cyan)', border: '1px solid rgba(0, 200, 255, 0.3)'
              }}>PRO MODE</span>
            )}
          </div>
          <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: '0 0 10px 0', wordBreak: 'break-all' }}>
            {fileName}
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px' }}>
            {[
              { label: 'Blocks', value: totalBlocks, color: '#fff' },
              { label: 'Flagged', value: flaggedVisible.length, color: 'var(--color-ai)' },
              { label: 'Excluded', value: excludedCount, color: 'var(--text-secondary)' },
              { label: 'Words', value: totalWords?.toLocaleString(), color: 'var(--accent-cyan)' }
            ].map(s => (
              <div key={s.label} style={{
                background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border-glass)',
                borderRadius: '8px', padding: '6px 12px', textAlign: 'center'
              }}>
                <div style={{ fontSize: '1rem', fontWeight: 800, color: s.color }}>{s.value}</div>
                <div style={{ fontSize: '0.65rem', color: 'var(--text-secondary)', marginTop: '2px' }}>{s.label}</div>
              </div>
            ))}
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', flexShrink: 0 }}>
          <button
            className="btn btn-primary"
            onClick={downloadReport}
            disabled={isDownloadingReport}
            style={{ fontSize: '0.8rem', padding: '8px 16px' }}
          >
            {isDownloadingReport ? 'Generating...' : 'Download Report PDF'}
          </button>
          <button
            className="btn btn-secondary"
            onClick={downloadHighlightedPdf}
            disabled={isDownloadingPdf || !canDownloadHighlighted}
            title={
              !canDownloadHighlighted
                ? 'Only available for uploaded PDF documents'
                : (flaggedVisible.length > 0 && !hasBboxHighlights ? 'PDF text layout boxes unavailable for this file' : 'Download annotated PDF')
            }
            style={{ fontSize: '0.8rem', padding: '8px 16px' }}
          >
            {isDownloadingPdf ? 'Annotating...' : 'Highlighted PDF'}
          </button>
          <button
            className="btn btn-secondary"
            onClick={onReset}
            style={{ fontSize: '0.8rem', padding: '8px 16px' }}
          >
            Scan Another
          </button>
        </div>
      </div>

      {/* ════════ FILTER BAR ════════ */}
      <FilterPanel filters={filters} onFilterChange={setFilters} />

      {/* ════════ MAIN CONTENT: Side-by-Side ════════ */}
      <div className="detector-grid">

        {/* LEFT: Text with inline highlights */}
        <div className="glass-panel" style={{ padding: '20px', maxHeight: '600px', overflowY: 'auto' }}>
          <h3 style={{ fontSize: '0.85rem', fontWeight: 700, color: 'var(--text-secondary)', marginBottom: '12px', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            Document Analysis
          </h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {visibleBlocks.map((block) => {
              const prob = block.aiProbability;
              const isFlagged = !block.exclude && prob !== null && prob >= filters.sensitivityThreshold;
              const bgColor = block.exclude
                ? 'rgba(255,255,255,0.02)'
                : isFlagged
                  ? prob > 90
                    ? 'rgba(0, 255, 255, 0.08)'
                    : prob > 70
                      ? 'rgba(255, 165, 0, 0.08)'
                      : 'rgba(255, 255, 0, 0.06)'
                  : 'rgba(48, 209, 88, 0.04)';

              const borderColor = block.exclude
                ? 'var(--border-glass)'
                : isFlagged
                  ? prob > 90
                    ? 'rgba(0, 255, 255, 0.3)'
                    : prob > 70
                      ? 'rgba(255, 165, 0, 0.3)'
                      : 'rgba(255, 255, 0, 0.25)'
                  : 'rgba(48, 209, 88, 0.15)';

              return (
                <div key={block.blockIndex} style={{
                  background: bgColor,
                  border: `1px solid ${borderColor}`,
                  borderRadius: '8px',
                  padding: '10px 12px',
                  borderLeft: `3px solid ${block.exclude ? 'var(--text-secondary)' : (isFlagged ? getProbColor(prob) : 'var(--color-human)')}`
                }}>
                  <p style={{ fontSize: '0.85rem', lineHeight: '1.6', color: block.exclude ? 'var(--text-secondary)' : '#e4e4e7', margin: 0 }}>
                    {block.text}
                  </p>
                  <div style={{ display: 'flex', gap: '8px', marginTop: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                    <span style={{
                      fontSize: '0.65rem', fontWeight: 700, padding: '2px 6px', borderRadius: '4px',
                      background: 'rgba(0,200,255,0.1)', color: 'var(--accent-cyan)'
                    }}>
                      #{block.blockIndex + 1}
                    </span>
                    {block.pageNumber && (
                      <span style={{ fontSize: '0.65rem', color: 'var(--text-muted)' }}>
                        p.{block.pageNumber}
                      </span>
                    )}
                    {block.exclude ? (
                      <span style={{
                        fontSize: '0.65rem', fontWeight: 600, padding: '2px 6px', borderRadius: '4px',
                        background: 'rgba(255,255,255,0.05)', color: 'var(--text-secondary)'
                      }}>
                        Excluded: {block.excludeReason}
                      </span>
                    ) : (
                      <span style={{
                        fontSize: '0.65rem', fontWeight: 700, padding: '2px 6px', borderRadius: '4px',
                        background: isFlagged ? 'rgba(255,69,58,0.15)' : 'rgba(48,209,88,0.1)',
                        color: getProbColor(prob)
                      }}>
                        AI: {prob.toFixed(1)}%
                      </span>
                    )}
                    {block.model && !block.exclude && (
                      <span style={{ fontSize: '0.65rem', color: 'var(--text-secondary)' }}>
                        via {block.model}
                      </span>
                    )}

                    {isFlagged && !block.exclude && (
                      <button
                        onClick={() => {
                          if (humanizedResults[block.blockIndex]) {
                            setComparisonBlock(block);
                          } else {
                            handleHumanize(block);
                          }
                        }}
                        disabled={humanizingIndex !== null}
                        style={{
                          background: 'rgba(0, 200, 255, 0.1)',
                          border: '1px solid rgba(0, 200, 255, 0.3)',
                          borderRadius: '4px',
                          color: 'var(--accent-cyan)',
                          fontSize: '0.65rem',
                          fontWeight: 700,
                          padding: '2px 8px',
                          cursor: 'pointer',
                          marginLeft: 'auto',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '4px'
                        }}
                      >
                        {humanizingIndex === block.blockIndex ? (
                          <>
                            <span style={{
                              display: 'inline-block',
                              width: '8px',
                              height: '8px',
                              border: '1.5px solid var(--accent-cyan)',
                              borderTopColor: 'transparent',
                              borderRadius: '50%',
                              animation: 'spin 0.8s linear infinite'
                            }} />
                            Rewriting...
                          </>
                        ) : humanizedResults[block.blockIndex] ? (
                          'View Rewrite'
                        ) : (
                          'Humanize'
                        )}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* RIGHT: Flagged blocks list */}
        <div className="glass-panel" style={{ padding: '20px', maxHeight: '600px', overflowY: 'auto' }}>
          <h3 style={{ fontSize: '0.85rem', fontWeight: 700, color: 'var(--text-secondary)', marginBottom: '12px', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            Flagged Blocks ({sortedFlagged.length})
          </h3>
          {sortedFlagged.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '40px 0' }}>
              <p style={{ color: 'var(--color-human)', fontSize: '0.9rem', fontWeight: 600 }}>
                No blocks flagged above {filters.sensitivityThreshold}% threshold
              </p>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {sortedFlagged.map((block) => (
                <div key={block.blockIndex} style={{
                  background: 'rgba(255,255,255,0.02)',
                  border: '1px solid var(--border-glass)',
                  borderRadius: '8px',
                  padding: '10px 12px',
                  borderLeft: `3px solid ${getProbColor(block.aiProbability)}`
                }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                    <span style={{
                      fontSize: '0.65rem', fontWeight: 700, padding: '2px 8px', borderRadius: '4px',
                      background: 'rgba(0,200,255,0.1)', color: 'var(--accent-cyan)'
                    }}>
                      Block #{block.blockIndex + 1}
                    </span>
                    <span style={{ fontSize: '0.7rem', fontWeight: 700, color: getProbColor(block.aiProbability) }}>
                      AI: {block.aiProbability.toFixed(1)}%
                    </span>
                  </div>
                  <p style={{ fontSize: '0.8rem', color: '#e4e4e7', margin: '0 0 10px 0', lineHeight: '1.5' }}>
                    {block.text.length > 150 ? `${block.text.slice(0, 150)}...` : block.text}
                  </p>
                  <button
                    onClick={() => {
                      if (humanizedResults[block.blockIndex]) {
                        setComparisonBlock(block);
                      } else {
                        handleHumanize(block);
                      }
                    }}
                    disabled={humanizingIndex !== null}
                    className="btn btn-secondary"
                    style={{ fontSize: '0.7rem', padding: '5px 10px', width: '100%' }}
                  >
                    {humanizingIndex === block.blockIndex
                      ? 'Rewriting...'
                      : humanizedResults[block.blockIndex]
                        ? 'View Rewritten Comparison'
                        : 'Rewrite / Humanize'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* ════════ BOTTOM PANEL: AI Forensic Explainer ════════ */}
      {aiAuditExplanation && (
        <div className="glass-panel" style={{ padding: '24px 30px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <h3 style={{ fontSize: '1rem', fontWeight: 800, margin: 0 }}>Linguistic Forensic Audit</h3>
          <div style={{ borderTop: '1px solid var(--border-glass)', paddingTop: '12px' }}>
            {renderMarkdown(aiAuditExplanation)}
          </div>
        </div>
      )}

      {/* Comparison Modal for Original vs Rewritten */}
      {comparisonBlock && (() => {
        const rewrite = humanizedResults[comparisonBlock.blockIndex];
        const recheckProb = rewrite?.localAiProbability;
        return (
          <div style={{
            position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
            background: 'rgba(0,0,0,0.85)', backdropFilter: 'blur(8px)',
            display: 'flex', justifyContent: 'center', alignItems: 'center',
            zIndex: 1000, padding: '20px'
          }}>
            <div className="glass-panel" style={{
              width: '100%', maxWidth: '900px', maxHeight: '90vh',
              display: 'flex', flexDirection: 'column', overflow: 'hidden'
            }}>
              <div style={{
                padding: '20px 24px', borderBottom: '1px solid var(--border-glass)',
                display: 'flex', justifyContent: 'space-between', alignItems: 'center'
              }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 800 }}>
                    Text Rewrite Comparison (Block #{comparisonBlock.blockIndex + 1})
                  </h3>
                  <p style={{ margin: '4px 0 0 0', fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                    Side-by-side comparison with local heuristic re-check of the rewritten text.
                  </p>
                </div>
                <button
                  onClick={() => setComparisonBlock(null)}
                  aria-label="Close modal"
                  style={{
                    background: 'none', border: 'none', color: '#fff', fontSize: '1.5rem',
                    cursor: 'pointer', opacity: 0.8
                  }}
                >
                  ×
                </button>
              </div>

              <div style={{
                flex: 1, overflowY: 'auto', padding: '24px',
                display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '20px'
              }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <span style={{ fontSize: '0.7rem', fontWeight: 700, color: 'var(--color-ai)', textTransform: 'uppercase' }}>
                    Original Block (AI: {comparisonBlock.aiProbability?.toFixed(1)}%)
                  </span>
                  <div style={{
                    flex: 1, padding: '16px', background: 'rgba(255,255,255,0.02)',
                    border: '1px solid rgba(255,69,58,0.15)', borderRadius: '8px',
                    fontSize: '0.85rem', lineHeight: '1.6', color: '#e4e4e7', whiteSpace: 'pre-wrap'
                  }}>
                    {comparisonBlock.text}
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <span style={{
                    fontSize: '0.7rem',
                    fontWeight: 700,
                    color: typeof recheckProb === 'number' ? getProbColor(recheckProb) : 'var(--accent-cyan)',
                    textTransform: 'uppercase'
                  }}>
                    Rewritten Text {typeof recheckProb === 'number' ? `(Local re-check: ${recheckProb.toFixed(1)}% AI)` : ''}
                  </span>
                  <div style={{
                    flex: 1, padding: '16px', background: 'rgba(48,209,88,0.03)',
                    border: '1px solid rgba(48,209,88,0.2)', borderRadius: '8px',
                    fontSize: '0.85rem', lineHeight: '1.6', color: '#fff', whiteSpace: 'pre-wrap'
                  }}>
                    {rewrite?.text}
                  </div>
                </div>
              </div>

              <div style={{
                padding: '16px 24px', borderTop: '1px solid var(--border-glass)',
                display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                gap: '12px', flexWrap: 'wrap',
                background: 'rgba(0,0,0,0.2)'
              }}>
                <span style={{ fontSize: '0.7rem', color: 'var(--text-secondary)' }}>
                  Method: {rewrite?.method}
                </span>
                <div style={{ display: 'flex', gap: '10px' }}>
                  <button
                    className="btn btn-secondary"
                    onClick={() => setComparisonBlock(null)}
                    style={{ fontSize: '0.75rem', padding: '6px 14px' }}
                  >
                    Close
                  </button>
                  <button
                    className="btn btn-primary"
                    onClick={() => handleCopyHumanized(comparisonBlock.blockIndex)}
                    style={{ fontSize: '0.75rem', padding: '6px 14px' }}
                  >
                    {copiedId === comparisonBlock.blockIndex ? 'Copied!' : 'Copy Rewritten Text'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

    </div>
  );
}
