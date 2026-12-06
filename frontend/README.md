# OmniDetect AI — Frontend

React 19 + Vite frontend for the OmniDetect AI forensic analysis suite.

This directory is intentionally **self-contained** so it can be deployed directly on Vercel (with Root Directory set to `frontend`) without requiring files outside `frontend/`.

## Modes

- **Proxied Mode**: When `VITE_BACKEND_URL` is configured (or during local dev via Vite's `/api` proxy to `http://127.0.0.1:5000`), scans are submitted to the Express backend so API keys stay server-side.
- **Standalone Browser Mode**: When no backend responds to `/api/health`, image/audio/document heuristics and PDF exports run directly in the browser.

## Scripts

```bash
npm install
npm run dev      # Start Vite dev server (http://localhost:5173)
npm run lint     # Run oxlint
npm run build    # Build production bundle to dist/
npm run preview  # Preview production build
```

## Shared Pure-JS Modules

The following four modules are mirrored identically from `../backend/services/` and verified byte-for-byte by `backend/tests/textPipelineAndDetector.test.js`:
- `src/services/textDetector.js`
- `src/services/textPipeline.js`
- `src/services/pdfAnnotator.js`
- `src/services/reportGenerator.js`
