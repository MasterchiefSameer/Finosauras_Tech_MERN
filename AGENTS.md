# Finosauras

Real-time Indian equity earnings-call pipeline built with Node.js, Express, SQLite, and React. An unattended NSE and BSE watcher ingests concall PDFs, extracts coordinate-ordered speaker turns, produces strictly grounded JSON and Markdown summaries with verbatim quotes, and streams live status and summaries over `/ws/feed`.

This file is the project's memory: it holds every decision that is still true. Plans in `prompts/` are history.

## Commands

Windows PowerShell 5.1 uses `;` (never `&&`) between sequential shell commands.

~~~powershell
npm run install:all          # install root, server, and client dependencies
npm run dev                  # start Express API + WebSocket (:8000) and Vite React UI (:5173)
npm run demo                 # offline demo replay from data/samples/ (zero API keys needed)
npm run server               # start Express + WebSocket backend standalone (:8000)
cd server; npm test          # run server sanity and SQLite schema checks
cd client; npm run build     # production bundle & syntax check for React UI
~~~

## Node, PDF & Gemini

- Node.js v24 runs CommonJS in `server/` (`"type": "commonjs"`) and ESM in `client/`.
- `@google/genai` evolves fast; never write legacy `@google/generative-ai` calls from memory. Before touching `server/services/summarizer.service.js`, load the `gemini-api-dev` skill and verify method signatures against the `gemini-api-docs` MCP server.
- `pdfjs-dist` v4 in Node requires the legacy entry (`pdfjs-dist/legacy/build/pdf.mjs` loaded via dynamic `import()`) to avoid browser worker/canvas errors.
- `client/` is a Vite + React 19 app. During `npm run dev`, Vite proxies `/api` and `/ws` to `http://127.0.0.1:8000`; in production, Express serves `client/dist/`.

## Who owns what

Each module has one job. Ask before moving a responsibility to a different module.

- **Config & Watchlist:** `server/config/index.js` loads `.env` (`server/.env` and root `.env`), resolves `data/` paths, enforces `pollIntervalSeconds >= 15`, and defines the 10-company, 6-sector `DEFAULT_WATCHLIST` (`TCS`, `INFY`, `HDFCBANK`, `ICICIBANK`, `TATAMOTORS`, `MARUTI`, `SUNPHARMA`, `RELIANCE`, `SBIN`, `BHARTIARTL`).
- **Storage:** `server/db/storage.js` wraps `better-sqlite3` with `PRAGMA journal_mode = WAL` and `PRAGMA foreign_keys = ON`. Owns `filings` (`DISCOVERED` -> `EXTRACTED` -> `SUMMARIZING` -> `COMPLETED` / `FAILED`), `summaries` (`ON DELETE CASCADE`), and ±2 day `julianday(call_date)` duplicate lookups.
- **Exchange Watcher:** `server/services/watcher.service.js` polls NSE (`corporate-announcements`) and BSE (`AnnSubCategoryGetData`) via `ExchangeSession` (`axios` + `axios-cookiejar-support` + `tough-cookie`). Warms cookies on both homepages, re-warms on `401`/`403`, backs off with jitter on `429`/`5xx`, filters strictly for concall transcripts, deduplicates across exchanges within ±2 days, falls back `AttachLive` -> `AttachHis` on BSE, and atomically saves `%PDF-`-verified files to `data/raw_transcripts/`.
- **PDF Extractor:** `server/services/extractor.service.js` parses PDFs with `pdfjs-dist` using coordinate sorting (descending `Y`, ascending `X` with two-column left-then-right ordering so columns never jumble), strips cover letters and running margins, normalizes NFKC ligatures, tags `Moderator` / `Management` / `Analyst` speaker turns, and rejects `< 250`-word link-only notices.
- **AI Summarizer & Grounding:** `server/services/summarizer.service.js` calls `@google/genai` (`interactions.create` with `gemini-4-hydrogen` default and `gemini-3.5-flash-lite` failover) using `CANONICAL_CONCALL_SCHEMA`, requires verbatim `evidence_quote` strings, runs deterministic `filterGroundedMetrics` and `filterGroundedGuidance` to drop any number absent from the transcript text, uses Map-Reduce above `140k` chars, and formats GFM Markdown.
- **WebSocket Feed:** `server/services/websocket.service.js` serves `/ws/feed` via `ws` with 15s heartbeats and broadcasts `CONNECTED`, `FILING_STATUS`, and `NEW_SUMMARY` events.
- **REST API, Coordinator & Controllers:** `server/server.js` bootstraps HTTP/WS and `server/services/coordinator.service.js` (unattended Watch -> Extract -> Summarize -> Broadcast daemon); `server/app.js`, `server/routes/`, and `server/controllers/` expose `/api/health`, `/api/companies`, `/api/filings`, `/api/filings/:id`, `/api/summaries/:id`, and `/api/demo/replay`.
- **Offline Demo:** `server/services/demo.service.js` replays bundled PDFs in `data/samples/` and verified outputs in `data/sample_outputs/` into `data/demo_pipeline.db` without internet or API keys.
- **Server Tests:** `server/tests/{watcher,extractor,summarizer,server}.test.js` run the Node test suite for concall filtering, deduplication, cookie/retry handling, SQLite storage, two-column PDF coordinate sorting, speaker segmentation, numeric grounding, REST APIs, `/ws/feed` heartbeats, and offline demo streaming.
- **Research Desk UI:** `client/src/` (`hooks/useConcallFeed.js`, `components/{TopBar,FilingSidebar,SummaryReader}.jsx`, `index.css` custom properties) renders the live `/ws/feed` connection pill, 10-company watchlist & lifecycle queue sidebar, and split-pane dossier (`Structured brief`, `Markdown`, `Raw JSON` with verbatim `evidence_quote` citation drawers).

## Rules

- Secret keys (`GEMINI_API_KEY`) never reach `client/` or git. Read them only in `server/config/index.js` from `.env`. Never commit `.env`; keep variable names without values in `.env.example`.
- Zero hallucination: every reported metric and guidance item must carry a verbatim `evidence_quote` from the transcript, and `filterGroundedMetrics` deterministically drops unverified figures. Never guess or extrapolate; return `[]` or `null` when absent.
- Exchange politeness: warm homepage cookies before API queries, send realistic Chrome headers, enforce >= 15–30s polling intervals, back off with jitter on `403`/`429`, and process NSE/BSE duplicates within ±2 days once.
- Offline reliability: `npm run demo` must always run cleanly offline with zero API keys.
- Plans live exclusively in `prompts/NN-feature-name.md`. Never create duplicate plan files in external artifact directories.
- Ask before adding a dependency or service, changing the SQLite or JSON summary schema, or deleting data.
- Whenever you need input or approval from the user, ask through your tool's built-in question panel (`ask_question`) so they pick from options instead of typing. Give two to four clear options with `(Recommended)` first. Fall back to plain text only if no such panel exists.

## How we build features

For a new phase, feature, or change across several files. Small fixes and questions skip this.

1. **Understand.** Read the code involved. Open an earlier plan in `prompts/` only if this feature builds directly on it (pick by file name). Read current docs for the APIs you'll use, and load the matching skill (see `.md/01-ai-skills-and-plugins.md`: `gravitas`, `pdf`, `gemini-api-dev`, `javascript-testing-patterns`, `vercel-react-best-practices`, `frontend-design`, `webapp-testing`). Don't write version-specific APIs from memory.
2. **Ask.** If a real decision is unclear (scope, visible behavior, data shape), ask in the question panel, batching questions into one round and following up only if the answers raise new ones. Pick defaults for the rest and list them. If a decision in this file looks wrong, raise it instead of changing it.
3. **Plan.** Copy `prompts/TEMPLATE.md` to `prompts/NN-feature-name.md` (next two-digit number) and fill it in with `Status: draft` strictly inside `prompts/`. The plan must be self-contained, so a fresh session can build it from this file plus the plan alone.
4. **IMPORTANT: stop and wait.** Write no app code until the user approves the plan. Ask for approval in the question panel (approve, or request changes). If they request changes, update the plan in `prompts/` and ask again. On approval, set `Status: approved`.
5. **Build** step by step, checking each one. If a step turns out wrong, stop and explain instead of redesigning.
6. **Close out.**
   - Run the plan's Verification and give the report described under Reporting.
   - Add a short `## Result` to the plan in `prompts/` and set `Status: done`.
   - Update this file: put each lasting decision in the section it belongs to. Replace or remove rules that are no longer true instead of appending. Keep this file under 150 lines.

## Building the UI

- Follow an institutional equity-research desk aesthetic (`#0b0f19` dark surface, crisp borders, tabular figures for metrics, semantic lifecycle badges).
- Map every color, font, spacing value, and radius to CSS custom properties in `client/src/` instead of scattering hardcoded hex values.
- After building UI changes, launch the stack, open it with the browser agent, trigger a demo stream over `/ws/feed`, take a screenshot, verify zero console/WebSocket errors, and fix layout or state issues before reporting done.

## Reporting

End every piece of work that changes code (features and fixes, not answers to questions) with this report. Use these headings in this order, and leave out any section that would be empty.

- **Done:** one line on the outcome, then the files changed and what changed in each.
- **Verified:** each check with ✅ or ❌ and its evidence (command output, screenshot). List what wasn't checked as ❌ with the reason. Never mark something ✅ without running it.
- **You need to:** numbered actions only the user can take, such as API keys or environment settings.
- **Test it yourself:** numbered steps to reproduce the result from a fresh start, ending with `Expected:` and what the user should see.
- **Notes:** defaults picked, trade-offs, and anything left for later.

## Checks

- Server sanity tests and client production build (`npm run build`) pass before any phase is called done.
- Screens that load or stream data handle loading, reconnecting, error, and empty states cleanly.
- AI summaries are checked against transcript text: any ungrounded number or malformed PDF fails safely without crashing the daemon.
