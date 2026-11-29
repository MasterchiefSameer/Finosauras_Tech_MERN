# Finosauras Concall Pipeline

Real-time Indian equity concall transcript ingestion, extraction, structured AI summarization, and WebSocket streaming pipeline for NSE and BSE filings.

This file is the project's memory: it holds every architectural decision, operational boundary, and standard that is still true. Plans in `prompts/` are history.

## Commands

Note: Windows PowerShell 5.1 uses `;` (not `&&`) between commands.

~~~powershell
& "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe" -m venv venv; .\venv\Scripts\Activate.ps1
.\venv\Scripts\python.exe -m pip install -r requirements.txt
.\venv\Scripts\python.exe run.py                                  # Run entire pipeline (Watcher + Server + UI + WS)
.\venv\Scripts\python.exe run.py --demo                           # Run in demo mode (replays bundled sample PDFs offline)
.\venv\Scripts\python.exe scripts/test_watcher.py --max-downloads 3 # Live NSE + BSE watcher smoke test
.\venv\Scripts\python.exe scripts/test_extractor.py               # Verify Stage 2 PDF extraction on local PDFs
.\venv\Scripts\python.exe scripts/test_summarizer.py --symbol TCS # Live Stage 2 -> Stage 3 AI summary check
.\venv\Scripts\python.exe scripts/test_server.py                  # Verify Stage 4 REST APIs and /ws/feed
.\venv\Scripts\python.exe -m pytest tests/ -v --cov=src           # Run all tests with coverage
.\venv\Scripts\python.exe -m ruff check .; .\venv\Scripts\python.exe -m ruff format --check .
~~~

## Who owns what

Each module has one clear responsibility. Ask before moving a responsibility to another module:

- **Configuration (`src/config.py`):** Typed `pydantic-settings` loader for `.env` keys (`gemini-4-hydrogen` primary via `google-genai` Interactions API, auto-upgrading legacy `gemini-1.5`/`2.0`/`2.5` names, plus optional Groq/OpenAI via `openai`), runtime directory creation, politeness bounds (`poll_interval_seconds >= 15`), and the 8-company 5-sector `DEFAULT_WATCHLIST`.
- **Exchange Watcher (`src/watcher/`):** Polls NSE (`nse_client.py`) and BSE (`bse_client.py`) announcement feeds using `ExchangeHttpSession` (`http_session.py`: Chrome headers, homepage cookie warming + `401`/`403` re-warming, `Retry-After`/jitter backoff, `%PDF-` signature validation, and BSE `AttachLive` -> `AttachHis` fallback). `models.py` filters strictly for concall transcripts (rejecting schedules, audio-only links, and AGMs); `deduplicator.py` deduplicates cross-exchange filings within a `±2 day` window; `ingester.py` orchestrates poll -> dedup -> PDF download -> SQLite `DISCOVERED` insert.
- **Document Ingest & Storage (`src/storage/`):** Manages local downloaded PDFs in `data/raw_transcripts/` and WAL-enabled async SQLite metadata (`data/pipeline.db` via `aiosqlite` in `src/storage/db.py`). Tracks sources (`NSE`, `BSE`, `DEMO`), filing lifecycle states (`DISCOVERED`, `EXTRACTED`, `SUMMARIZING`, `COMPLETED`, `FAILED`), and linked `summaries`.
- **Extractor (`src/extractor/`):** Uses `import pymupdf` (PyMuPDF 2.2) in `pdf_parser.py` to extract raw page blocks, `cleaner.py` to normalize Unicode ligatures (`ﬁ`/`ﬂ`), prune Page-1 stock-exchange cover letters, repeating top/bottom headers/footers, and `Page X of Y` markers, and `speaker_tagger.py` to segment colon-delimited, hanging-indent, and colon-less speaker turns into `Moderator`, `Management`, and `Analyst` roles (`models.py`). Triggers `pytesseract` OCR fallback on low-density image-bearing/zero-text pages and raises `InsufficientTranscriptError` on `< 200`-word link-only intimations so Stage 3 never summarizes empty cover letters.
- **AI Summarizer (`src/summarizer/`):** Enforces strict Pydantic v2 JSON validation (`schemas.py`: `ConcallSummary` + `$defs`-free `inline_json_schema`), anti-hallucination prompting + deterministic numeric grounding verification (`prompts.py`: `filter_grounded_metrics`), speaker-boundary Map-Reduce chunking (`chunker.py` for `> 140k`-char transcripts or smaller-window providers), deterministic GFM Markdown generation (`markdown_formatter.py`), and async LLM execution (`llm_client.py` via `google-genai` `client.aio.interactions.create` with automatic `503` failover from `gemini-4-hydrogen` -> `gemini-3.5-flash-lite` -> `gemini-3.1-flash-lite`, plus Groq/OpenAI fallback).
- **Server & Real-Time Feed (`src/server/`):** FastAPI app (`app.py`, `schemas.py`) exposing typed REST endpoints (`/api/health`, `/api/companies`, `/api/filings`, `/api/filings/{id}`, `/api/summaries/{id}`), `app.frontend()` static hosting, fault-tolerant WebSocket manager (`websocket.py` on `/ws/feed` emitting `CONNECTED`, `FILING_STATUS`, `NEW_SUMMARY`, and `HEARTBEAT`), and unattended `lifespan` daemon (`coordinator.py`: `PipelineCoordinator` gluing Stage 1 -> Stage 2 -> Stage 3 -> WS broadcast).
- **UI & Entrypoint (`src/static/`, `src/demo.py`, `run.py`):** Zero-build institutional research desk (`index.html`, `styles.css`, `app.js`) connecting to `/ws/feed` with auto-reconnect, live status pills, `Structured brief` / `Markdown` / `Raw JSON` tabs, verbatim `evidence_quote` toggles, and `Copy JSON`. `run.py` boots live mode (`data/pipeline.db`) or offline-reliable `--demo` mode (`src/demo.py` -> `data/demo_pipeline.db` replaying `data/samples/` PDFs; 5 multi-sector verified sample outputs live in `data/sample_outputs/`).

## Technical Guardrails (From Finosauras Assessment)

These technical requirements are strict constraints from the assignment specification:

- **Language & Runtime:** Python 3.10+ preferred. Keep external dependencies well-justified in `requirements.txt`.
- **System Nature (Real-time vs Batch):** This is an **unattended, real-time daemon pipeline**, not an ad-hoc batch script. Stages 1 through 4 must run continuously and automatically without manual intervention.
- **Two Hard Non-Negotiables:**
  1. **Strictly Zero Hallucination:** Every single claim, metric, and quotation must be directly grounded in the transcript text. Never infer, fabricate, or extrapolate missing metrics.
  2. **Long Transcript Handling:** Earnings calls run 15 to 40+ pages (15,000 to 25,000+ words). The pipeline must implement a robust strategy (large-context LLM handling or map-reduce chunking) that avoids truncated text or context blowout.
- **Scraper Friction Controls:**
  - NSE (`nseindia.com`) and BSE (`bseindia.com`) actively block raw scrapers.
  - Mandatory session management: warm up session cookies with homepage `GET` before querying announcement APIs.
  - Realistic browser headers (`User-Agent`, `Referer`, `Accept-Language`) on every request.
  - Exponential backoff with jitter on 403 / 429 status codes; polite request intervals.
  - Cross-exchange de-duplication: the exact same transcript filed on both exchanges must be processed exactly once.
- **PDF Extraction Robustness:**
  - Handle multi-column layouts, running headers/footers, page numbering, and disclaimer boilerplate.
  - Separate speaker dialogue tags (`Moderator:`, `Management:`, analyst names).
  - Include an OCR fallback mechanism (`pytesseract`) for image-only or scanned PDFs.
- **Dual Summarization Output:** Every processed transcript must yield:
  1. A machine-readable **JSON object strictly matching the Finosauras schema** (validated via Pydantic).
  2. A clean, human-readable **Markdown summary** (TL;DR, commentary, guidance, metric tables, Q&A, risks).
- **Serving & Streaming Interfaces:**
  - Expose a WebSocket endpoint (`/ws/feed`) so any downstream service can subscribe to real-time summary streams.
  - Host a minimal UI to browse processed companies, review processing status, and inspect summaries as they land.
- **One-Command Boot:** The entire stack (Watcher daemon + Extractor + Summarizer + FastAPI backend + WebSocket + UI) must come up with **a single command** (`python run.py`).
- **Evaluation Scope:** Minimum 5–10 listed companies across diverse sectors (e.g., Banking, Auto, IT, Pharma, Energy). Sample outputs must be included for at least 3 companies.
- **Deliverables & Submission Integrity:**
  - A comprehensive `README.md` explaining setup, run instructions, design decisions, trade-offs, and "what I'd do with more time."
  - Notes on known limitations and edge cases.
  - Zero hardcoded API keys or secrets in the repo.

## Rules

- **Zero Hallucination (Strict Grounding):** Every metric, revenue number, margin, guidance, and analyst question must strictly come from the transcript. If a metric or guidance is not explicitly stated in the call, omit or mark as null. Never extrapolate or guess figures.
- **No Secrets in Repo:** LLM keys (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`) and server secrets are strictly loaded from `.env`. Never commit `.env`. Keep variable templates in `.env.example`.
- **Scraper Politeness:** NSE/BSE anti-bot policies block aggressive crawlers. Never flood exchange endpoints. Cache session cookies, use realistic browser headers, and enforce a minimum 15-30s poll interval with exponential backoff on HTTP 403/429.
- **Deduplication:** The same earnings call transcript filed on both NSE and BSE must be detected and processed only once.
- **Single Command Startup:** Evaluators must be able to boot everything with `python run.py`.
- **Offline Reliability:** Because live exchange feeds are unpredictable outside Indian market hours, `python run.py --demo` must seamlessly process pre-bundled offline PDFs from `data/samples/`.
- **Ask Before Adding Dependencies or Changing Schemas:** Ask before adding unlisted libraries, external services, or modifying SQLite/JSON schemas once data exists. Enhancements to the Finosauras JSON schema must be backward-compatible and justified in `README.md`.
- **User Question Panels:** Whenever you need input or approval from the user, ask through the built-in question panel (`ask_question`) so they pick from 2–4 clear options (with `(Recommended)` first) instead of typing. Fall back to plain text only if no panel exists.

## How we build features

For any phase, new feature, or change across several files (small fixes and questions skip this):

1. **Understand.** Read the code involved. Open an earlier plan in `prompts/` only if this work builds directly on it (pick by file name). Read current docs for the APIs you'll use, and load the matching skill (see `.md/01-ai-skills-and-plugins.md`). Never write version-specific APIs from memory.
2. **Ask.** If a real decision is unclear (scope, visible behavior, data shape, exchange endpoint behavior), ask in the question panel, batching questions into one round. Pick sensible defaults for the rest and list them. If a decision in `AGENT.md` looks wrong, raise it instead of changing it silently.
3. **Plan.** Copy `prompts/TEMPLATE.md` to `prompts/NN-feature-name.md` (next two-digit number, e.g. `prompts/00-project-setup.md`) and fill it in with `Status: draft`. The plan must be self-contained so a fresh session can build it from `AGENT.md` plus that plan alone.
4. **IMPORTANT: stop and wait.** Write **no** application code until the user approves the plan. Ask for approval in the question panel (`(Recommended) Approve plan and build`, or `Request changes`). If they request changes, update `prompts/NN-feature-name.md` and ask again. On approval, set `Status: approved`.
5. **Build** step by step, checking each step as you go. If a step turns out wrong, stop and explain instead of silently redesigning.
6. **Close out.**
   - Run the plan's **Verification** steps and give the structured report described under **Reporting**.
   - Append a concise `## Result` section (outcome, files touched, verification summary) to `prompts/NN-feature-name.md` and set `Status: done`.
   - Update `AGENT.md`: put each lasting decision in the section it belongs to, replacing or removing outdated rules rather than appending. Keep `AGENT.md` under 150 lines.

## Reporting

Conclude every turn that finishes an execution phase or code change with these exact headings:

- **Done:** One-line summary, followed by the list of files created/modified and their exact roles.
- **Verified:** Each verification check with ✅ or ❌ and its concrete evidence (e.g., test output, schema validation logs, HTTP status).
- **You need to:** Action items only the user can perform (e.g., setting `GEMINI_API_KEY` in `.env`, installing Tesseract binary if OCR is enabled).
- **Test it yourself:** Numbered instructions to run and verify the new capability locally, ending with `Expected:` description.
- **Notes:** Trade-offs made, edge cases discovered, and what comes next.

## Checks

- Code syntax, type hints, and linting pass before calling a stage done.
- Schema validation via Pydantic succeeds with 0 validation errors on real concall transcripts.
- WebSockets handle disconnects, reconnects, and broadcasts gracefully without crashing the server.
- Failures on malformed or password-protected PDFs log clean error states in SQLite without blocking subsequent filings.
