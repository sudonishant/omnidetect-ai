import React, { useState, useEffect } from 'react';
import { saveKeys, getKeys } from '../services/keyManager';

/**
 * Settings configuration view.
 * Browser-supplied OpenRouter keys are kept strictly in memory for the current tab only
 * (never saved to localStorage). When connected to the Express backend, prefer setting
 * OPENROUTER_API_KEY on the server instead.
 */
export default function Settings({ settings, setSettings, backendInfo }) {
  const [keysInput, setKeysInput] = useState('');
  const [keyCount, setKeyCount] = useState(0);
  const [isSaving, setIsSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState(null);

  useEffect(() => {
    refreshKeyStatus();
  }, []);

  const refreshKeyStatus = async () => {
    try {
      const keys = await getKeys();
      setKeyCount(keys.length);
    } catch (err) {
      console.error('Failed to retrieve key status:', err);
    }
  };

  const handleSaveKeys = async () => {
    if (!keysInput || keysInput.trim().length === 0) {
      setStatusMsg({ text: 'Please enter one or more OpenRouter API keys starting with "sk-or-v1-".', error: true });
      return;
    }

    setIsSaving(true);
    setStatusMsg(null);

    try {
      const result = await saveKeys(keysInput);
      const ignoredNote = result.ignoredCount > 0
        ? ` (${result.ignoredCount} invalid token${result.ignoredCount > 1 ? 's' : ''} ignored)`
        : '';
      setStatusMsg({
        text: `Loaded ${result.savedCount} key${result.savedCount > 1 ? 's' : ''} in memory for this browser tab${ignoredNote}. Reloading clears them.`,
        error: false
      });
      setKeysInput('');
      await refreshKeyStatus();
    } catch (err) {
      setStatusMsg({ text: err.message, error: true });
    } finally {
      setIsSaving(false);
    }
  };

  const handleClearKeys = async () => {
    setIsSaving(true);
    setStatusMsg(null);
    try {
      await saveKeys(null);
      setStatusMsg({ text: 'In-memory API keys cleared for this tab.', error: false });
      await refreshKeyStatus();
    } catch (err) {
      setStatusMsg({ text: `Failed to clear keys: ${err.message}`, error: true });
    } finally {
      setIsSaving(false);
    }
  };

  const updateSetting = (key, value) => {
    setSettings(prev => ({ ...prev, [key]: value }));
  };

  return (
    <div style={{ maxWidth: '650px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '30px' }}>

      {/* Backend connection summary */}
      <div className="glass-panel" style={{ padding: '20px 24px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
        <div>
          <h3 style={{ fontSize: '0.95rem', fontWeight: 700, marginBottom: '4px' }}>Execution Mode</h3>
          <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
            {backendInfo?.connected
              ? `Connected to Express backend proxy${backendInfo.hasOpenRouterKey ? ' (server OpenRouter key active)' : ' (no server OpenRouter key configured)'}.`
              : 'Running in browser standalone mode. Local heuristics & PDF tools run directly in your browser.'}
          </p>
        </div>
        <span style={{
          fontSize: '0.75rem',
          fontWeight: 700,
          padding: '4px 10px',
          borderRadius: '99px',
          background: backendInfo?.connected ? 'rgba(48, 209, 88, 0.15)' : 'rgba(10, 132, 255, 0.15)',
          color: backendInfo?.connected ? 'var(--color-human)' : 'var(--accent-cyan)',
          border: `1px solid ${backendInfo?.connected ? 'rgba(48, 209, 88, 0.3)' : 'rgba(10, 132, 255, 0.3)'}`
        }}>
          {backendInfo?.connected ? 'Backend Proxy' : 'Browser Standalone'}
        </span>
      </div>

      {/* Tab-Only API Keys Configuration Panel */}
      <div className="glass-panel" style={{ padding: '30px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
        <div>
          <h2 style={{ fontSize: '1.3rem', fontWeight: 800, marginBottom: '6px' }}>OpenRouter API Keys (Tab Session)</h2>
          <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
            Optional for browser standalone mode. Add one or more OpenRouter keys to enable LLM deep audit explanations and rewriting.
          </p>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <label htmlFor="openrouter-keys" style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
            OpenRouter API Keys (one per line, must start with <code>sk-or-v1-</code>)
          </label>

          <textarea
            id="openrouter-keys"
            value={keysInput}
            onChange={(e) => setKeysInput(e.target.value)}
            placeholder="Paste sk-or-v1-... keys here (one key per line)"
            className="form-input"
            autoComplete="off"
            spellCheck={false}
            style={{ minHeight: '110px', resize: 'vertical', fontFamily: 'var(--font-mono)', fontSize: '0.8rem' }}
          />

          <div style={{ display: 'flex', gap: '10px', marginTop: '5px' }}>
            <button
              onClick={handleSaveKeys}
              disabled={isSaving}
              className="btn btn-primary"
              style={{ flexGrow: 1 }}
            >
              {isSaving ? 'Loading...' : 'Load Keys for This Tab'}
            </button>
            {keyCount > 0 && (
              <button
                onClick={handleClearKeys}
                disabled={isSaving}
                className="btn btn-secondary"
                style={{ color: 'var(--color-ai)', borderColor: 'rgba(255, 69, 58, 0.2)' }}
              >
                Clear Keys
              </button>
            )}
          </div>

          <div style={{
            marginTop: '10px',
            padding: '12px',
            borderRadius: '8px',
            background: 'rgba(255, 255, 255, 0.02)',
            border: '1px solid var(--border-glass)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '8px'
          }}>
            <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>Browser Session Status:</span>
            <span style={{
              fontSize: '0.8rem',
              fontWeight: 700,
              color: keyCount > 0 ? 'var(--color-human)' : 'var(--text-muted)'
            }}>
              {keyCount > 0
                ? `${keyCount} key${keyCount > 1 ? 's' : ''} active in memory (clears on reload / 24h)`
                : 'No session keys loaded'}
            </span>
          </div>

          <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', lineHeight: '1.5' }}>
            *Security notice: User-supplied keys are held unencrypted in JavaScript memory for this tab only and are never persisted to <code>localStorage</code>. Reloading the tab requires re-entry. For shared or production deployments, configure <code>OPENROUTER_API_KEY</code> on the Express backend instead.
          </span>
        </div>

        {statusMsg && (
          <div style={{
            fontSize: '0.85rem',
            padding: '10px 14px',
            borderRadius: '6px',
            background: statusMsg.error ? 'rgba(239, 68, 68, 0.1)' : 'rgba(16, 185, 129, 0.1)',
            color: statusMsg.error ? 'var(--color-ai)' : 'var(--color-human)',
            border: `1px solid ${statusMsg.error ? 'rgba(239, 68, 68, 0.2)' : 'rgba(16, 185, 129, 0.2)'}`
          }}>
            {statusMsg.text}
          </div>
        )}
      </div>

      {/* Scan Defaults Calibration Panel (directly consumed by text scans & ScanResultsPage) */}
      <div className="glass-panel" style={{ padding: '30px', display: 'flex', flexDirection: 'column', gap: '22px' }}>
        <div>
          <h2 style={{ fontSize: '1.3rem', fontWeight: 800, marginBottom: '6px' }}>Default Scan Settings</h2>
          <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
            Configure default flagging threshold and academic exclusion filters applied to new text and document scans.
          </p>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', fontWeight: 600 }}>
            <span>Default Flagging Threshold</span>
            <span style={{ color: 'var(--accent-cyan)', fontFamily: 'var(--font-mono)' }}>{settings.defaultThreshold}%</span>
          </div>
          <input
            type="range"
            min="30"
            max="95"
            step="5"
            value={settings.defaultThreshold}
            onChange={(e) => updateSetting('defaultThreshold', parseInt(e.target.value, 10))}
            style={{
              width: '100%',
              accentColor: 'var(--accent-cyan)',
              cursor: 'pointer'
            }}
          />
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.7rem', color: 'var(--text-muted)' }}>
            <span>30% (Aggressive)</span>
            <span>50% (Balanced)</span>
            <span>95% (Strict)</span>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', borderTop: '1px solid var(--border-glass)', paddingTop: '16px' }}>
          {[
            { key: 'excludeQuotes', label: 'Exclude quoted blocks by default' },
            { key: 'excludeReferences', label: 'Exclude References / Bibliography sections by default' },
            { key: 'excludeShort', label: 'Exclude short blocks (< 10 words) by default' }
          ].map(item => (
            <label key={item.key} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.85rem', color: 'var(--text-primary)', cursor: 'pointer' }}>
              <span>{item.label}</span>
              <input
                type="checkbox"
                checked={Boolean(settings[item.key])}
                onChange={(e) => updateSetting(item.key, e.target.checked)}
                style={{ width: '16px', height: '16px', accentColor: 'var(--accent-cyan)', cursor: 'pointer' }}
              />
            </label>
          ))}
        </div>
      </div>

    </div>
  );
}
