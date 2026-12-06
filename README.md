# OmniDetect AI — Media Forensics & AI Detection Suite

OmniDetect AI is a full-stack forensic analysis application for inspecting **text documents (PDF, DOCX, TXT/MD)**, **images (PNG, JPG, WEBP, AVIF)**, and **audio recordings (MP3, WAV, FLAC, OGG, M4A)** for indicators of AI generation or post-processing.

It supports two execution modes automatically:
1. **Express Backend Proxy Mode** *(recommended for production)* — keeps API keys strictly server-side, stores scan history in SQLite, extracts PDF layout bounding boxes via `pdfjs-dist`, analyzes images with `sharp`, parses audio tags with `music-metadata`, and generates downloadable PDF reports.
2. **Browser Standalone Mode** — works directly on static hosts (e.g. Vercel with `root-directory=frontend`) when no backend is reachable, running local deterministic heuristics, PDF highlighting, and report generation client-side.

---

## Key Capabilities

- **Document & Text Forensics**
  - Extracts paragraph blocks from `.pdf` (preserving `pageNumber` and `bbox` coordinates via `pdfjs-dist`), `.docx` (`mammoth`), and plain text. Legacy binary `.doc` files are rejected cleanly with guidance to convert to `.docx`/PDF.
  - Excludes quoted blocks, short snippets (`< 10 words`), and `References` / `Bibliography` sections (with live toggleable re-scoring in the UI).
  - 7-metric local linguistic heuristic (multi-word transition matching, burstiness, bigram entropy, buzzword density, average word length, punctuation uniformity, repetition).
  - Optional neural classification via **Hugging Face Inference Router** (`router.huggingface.co/hf-inference/models`, requires `HF_API_TOKEN`) and LLM audit/rewriting via **OpenRouter** (`OPENROUTER_API_KEY`) with key rotation and local fallback.
  - Export **dark-themed Forensic Report PDFs** (WinAnsi-sanitized text, multi-page background fill) and **Highlighted PDFs** overlaid directly onto uploaded PDFs.
  - Built-in **Rewrite / Humanize** side-by-side comparison with honest local heuristic re-scoring of rewritten text.

- **Image Forensics (Deterministic)**
  - Pure-JS PNG `tEXt`/`iTXt` prompt & workflow chunk inspection (Stable Diffusion, ComfyUI, Midjourney, Automatic1111, etc.) + EXIF software tags (`exifr`) + C2PA/SynthID marker scanning *(note: markers are detected heuristically; cryptographic signature verification is not performed)*.
  - Deterministic Mulberry32 PRNG sampling across Sobel edge checks, boundary sharpness, PRNU noise variance, and median-filter residual checks so repeated scans of the same asset produce identical scores.
  - Error Level Analysis (ELA) and forensic heatmap generation with adjustable overlay opacity.
  - Pixel-level flat-color digital graphic / screenshot heuristic (filenames alone never bypass scoring).

- **Audio Forensics**
  - Strict word-boundary signature detection for **Suno**, **Udio**, and **ElevenLabs** (avoids false positives on `"audio"` or `"studio"`).
  - Supports `music-metadata` v11 `IComment[]` structured comment arrays and RIFF/WAV header container parsing in the browser.

---

## Security & Hardening

- **Server-side keys**: Stored via `OPENROUTER_API_KEY` env var (preferred) or encrypted locally at rest with **AES-256-GCM** (96-bit IV + authentication tag, `0600` file permissions).
- **Authenticated admin route**: `POST /api/settings/key` requires `ADMIN_API_TOKEN` via `Authorization: Bearer <token>` or `X-Admin-Token` using constant-time SHA-256 digest comparison (fails closed with `503` when unset).
- **Browser standalone keys**: Optional user-supplied OpenRouter keys in Settings are held **only in tab memory** (never written to `localStorage`) and expire on reload or after 24 hours.
- **CORS, rate limiting & headers**: Configurable `ALLOWED_ORIGINS` allowlist on Express + Socket.IO, in-memory rate limiters, `5mb` JSON limit, `30mb` Multer upload cap with JSON error handling, security headers (`nosniff`, `DENY`, `no-referrer`), and strict `scanId` path-containment validation on downloads.
- **Prompt isolation**: Untrusted document samples sent to OpenRouter are wrapped in XML delimiters (`<document_sample>`, `<source_text>`, `<text_block>`) with explicit system-prompt instructions to ignore embedded directives.

See [`SECURITY_REMEDIATION.md`](./SECURITY_REMEDIATION.md) for historical key remediation details.

---

## Prerequisites

- **Node.js `>= 22.13.0`** (LTS) and npm `>= 10`

---

## Quick Start

```bash
# 1. Install all dependencies (root, backend, frontend)
npm run install:all

# 2. Configure backend environment (optional for local heuristic mode)
cp .env.example backend/.env

# 3. Start backend (port 5000) and Vite frontend (port 5173) concurrently
npm run dev
```

Open `http://localhost:5173`. Vite automatically proxies `/api/*` and `/socket.io/*` requests to `http://127.0.0.1:5000`.

### Available Scripts

| Command | Description |
| --- | --- |
| `npm run install:all` | Install root, backend, and frontend dependencies |
| `npm run dev` | Run Express backend and Vite frontend together |
| `npm run dev:backend` | Run only the Express backend |
| `npm run dev:frontend` | Run only the Vite frontend |
| `npm run lint` | Lint frontend with `oxlint` |
| `npm run build` | Build production frontend bundle (`frontend/dist`) |
| `npm test` | Run isolated `node:test` backend & module-sync suite |

### Optional Live OpenRouter Integration Test

```bash
RUN_INTEGRATION_TESTS=true OPENROUTER_API_KEY=sk-or-v1-... npm test
```

---

## Backend API Endpoints

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Liveness and configuration status (no secrets exposed) |
| `GET` | `/api/settings/key/status` | Whether OpenRouter keys are configured (`env` / `store` / `none`) |
| `POST` | `/api/settings/key` | Save or clear encrypted local keys (`ADMIN_API_TOKEN` required) |
| `POST` | `/api/scan` | Block-level document/text scan (`multipart/form-data` or JSON) with option-aware SQLite caching & PDF generation |
| `GET` | `/api/scan/:scanId` | Fetch cached scan metadata & blocks |
| `GET` | `/api/scan/:scanId/download/:type` | Download `report` or `highlighted` PDF for a completed scan |
| `POST` | `/api/detect/text` | Single-shot text heuristic + optional OpenRouter audit |
| `POST` | `/api/detect/image` | Deterministic image forensic scan + ELA/heatmap |
| `POST` | `/api/detect/audio` | Audio container & metadata forensic scan |
| `POST` | `/api/detect/metadata` | Raw EXIF, PNG chunk, audio tag, and SHA-256 inspection |
| `POST` | `/api/humanize` | Rewrite flagged text via OpenRouter (or local fallback) with real local heuristic re-check |

---

## Deployment

- **Frontend (Vercel)**: Set Root Directory to `frontend`, Build Command `npm run build`, Output Directory `dist`. Set `VITE_BACKEND_URL` to your deployed backend URL (or leave blank for Browser Standalone Mode).
- **Backend (Render)**: Deploy directly using the included [`render.yaml`](./render.yaml) blueprint and configure `ALLOWED_ORIGINS`, `ADMIN_API_TOKEN`, and optional `OPENROUTER_API_KEY` / `HF_API_TOKEN` in Render's environment settings.

---

## Project Structure

```text
omnidetect-ai/
├── backend/
│   ├── server.js               # Express + Socket.IO API server
│   ├── scripts/
│   │   └── save_actual_keys.js # CLI helper to seed AES-256-GCM key store from backend/.env
│   ├── services/               # Forensic analyzers, PDF annotator/reporter, SQLite cache
│   └── tests/                  # Isolated node:test unit & integration tests
├── frontend/
│   ├── src/
│   │   ├── App.jsx             # Main dual-mode scanner UI
│   │   ├── config.js           # Relative / VITE_BACKEND_URL API helper
│   │   ├── components/         # ScanResultsPage, Settings, UI primitives
│   │   └── services/           # Self-contained browser forensic & PDF services
│   └── vite.config.js          # Dev server with /api & /socket.io proxy
├── .github/workflows/ci.yml    # GitHub Actions: lint, build, test on Node 22
├── .env.example                # Documented environment variables
├── render.yaml                 # Render backend deployment blueprint
└── LICENSE                     # MIT License
```

## License

[MIT](./LICENSE)
