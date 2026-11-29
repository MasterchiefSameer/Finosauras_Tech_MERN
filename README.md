# Finosauras Concall Pipeline (Node.js, React & SQL)

Real-time, unattended **NSE & BSE earnings call transcript ingestion, coordinate-aware PDF extraction, zero-hallucination AI summarization, and WebSocket streaming pipeline** built with Node.js, Express, SQLite (WAL mode), and React.

---

## Quickstart (One-Command Boot)

### Prerequisites
- **Node.js 20+ or 24+** (tested on `v24.19.0`)
- **npm** (tested on `11.17.0`)

```powershell
# 1. Install all dependencies across root, server, and client
npm run install:all

# 2. Option A: Offline Grading & Demo Replay (Zero API Key Required)
# Replays bundled real concall PDFs (TCS, HDFC Bank, Sun Pharma) through Stage 2 PDF extraction,
# zero-hallucination verification, SQLite tracking, and live /ws/feed WebSocket streaming:
npm run demo
```
Open **`http://127.0.0.1:8000`** in your browser. Click **"Replay Demo Stream"** in the top bar anytime to watch live status transitions (`Discovered` ➔ `Extracted` ➔ `Summarizing` ➔ `Completed`) and structured summaries stream in over WebSockets.

```powershell
# 3. Option B: Full Stack Live Development (Server + React UI)
npm run dev
```

---

## System Architecture

```text
  NSE Corporate Filings (/api/corporate-announcements)    BSE Corporate Filings (AnnSubCategoryGetData)
                         \                                           /
                          v                                         v
        +-----------------------------------------------------------------------------+
        | STAGE 1: WATCH & INGEST (server/watcher.js)                                 |
        | - Axios + CookieJar with Chrome headers & homepage session warming          |
        | - Exponential backoff on 429 / 5xx & strict concall keyword filtering       |
        | - Cross-exchange deduplicator (±2 day window across NSE symbol & BSE scrip) |
        +--------------------------------------+--------------------------------------+
                                               |
                                               v
        +-----------------------------------------------------------------------------+
        | STAGE 2: PDF EXTRACTION & NORMALIZATION (server/extractor.js)               |
        | - pdfjs-dist coordinate-aware block parser with 2-column layout sorting     |
        | - Strips SEBI cover letters, repeating margin banners & page numbers        |
        | - 3-format speaker segmentation: Moderator / Management / Analyst           |
        | - Flags <200-word IR link notices (e.g. Maruti Suzuki IR letter)            |
        +--------------------------------------+--------------------------------------+
                                               |
                                               v
        +-----------------------------------------------------------------------------+
        | STAGE 3: GROUNDED AI SUMMARIZER (server/summarizer.js)                      |
        | - Google GenAI SDK (@google/genai) with strict responseSchema validation   |
        | - Verbatim evidence_quote required on all metrics and guidance items        |
        | - Deterministic numeric grounding verifier (filterGroundedMetrics)          |
        | - Deterministic GFM Markdown generator (100% parity with JSON)              |
        +--------------------------------------+--------------------------------------+
                                               |
                                               v
        +-----------------------------------------------------------------------------+
        | STAGE 4 & STREAMING: EXPRESS + WEBSOCKET (server/server.js, websocket.js)   |
        | - WAL-mode synchronous SQLite (data/pipeline.db) via better-sqlite3         |
        | - REST: /api/health, /api/companies, /api/filings, /api/summaries/:id      |
        | - WebSocket: /ws/feed (CONNECTED, FILING_STATUS, NEW_SUMMARY)               |
        | - React 19 + Vite Dashboard (client/): Structured Brief | Markdown | JSON   |
        +-----------------------------------------------------------------------------+
```

---

## REST API & WebSocket Specification

| Method & Path | Description |
| :--- | :--- |
| `GET /` | Institutional real-time concall research dashboard (React) |
| `GET /api/health` | Server status, active WebSocket subscriber count, and database path |
| `GET /api/companies` | List of monitored Indian equities (`nse_symbol`, `bse_scrip`, `sector`) |
| `GET /api/filings` | List filings newest-first (`?status=COMPLETED`, `?symbol=TCS`, `?limit=50`) |
| `GET /api/filings/:id` | Filing lifecycle record + structured JSON & Markdown summary |
| `GET /api/summaries/:id` | Completed `ConcallSummary` JSON + Markdown + token telemetry |
| `POST /api/demo/replay` | Re-streams bundled sample PDFs live over `/ws/feed` |
| `WS /ws/feed` | Live JSON event stream (`CONNECTED`, `FILING_STATUS`, `NEW_SUMMARY`) |

---

## Design Decisions & Trade-Offs

1. **Why SQLite over External Databases for Evaluation:**  
   Using `better-sqlite3` in WAL mode gives microsecond synchronous reads and concurrent writes without requiring evaluators to install, configure, or run an external MongoDB or PostgreSQL service. The database file sits self-contained at `data/pipeline.db`.
2. **Zero-Hallucination Two-Layer Defense:**  
   - Layer 1: Schema enforces `evidence_quote` on every numeric metric and guidance target.
   - Layer 2: Post-generation JavaScript verifier (`filterGroundedMetrics`) checks that every reported digit sequence exists in the extracted transcript text before saving or broadcasting.
3. **Deterministic Markdown from Validated JSON:**  
   Instead of spending tokens on a second LLM pass for Markdown (which causes JSON-to-Markdown discrepancies), GFM Markdown is generated deterministically in code from the validated JSON structure.
