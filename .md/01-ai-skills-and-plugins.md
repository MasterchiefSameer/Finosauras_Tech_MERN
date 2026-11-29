# 01 — AI Skills & Plugins Reference Guide

This document catalogs all the AI Agent skills and plugins active in the **Finosauras Concall Pipeline (Node.js/React & SQL)** project, explaining their purpose, trigger conditions, and exactly when the agent should activate each during development and maintenance.

---

## 1. Active AI Skills (`.agents/skills/`)

| Skill Name | Core Domain | When to Use & Trigger Conditions |
| :--- | :--- | :--- |
| **`gravitas`** | **Engineering Reliability & Architecture** | **Always active across all phases.**<br>- Use whenever designing, refactoring, or writing multi-file features.<br>- Enforces the 6 invariants: ground before mutating, stay in declared scope, never exact-retry failures, and back every completion claim with observed test evidence. |
| **`gemini-api-dev`** | **Stage 3: AI Summarizer & Grounding** | **Use during LLM integration & prompt design (`server/summarizer.js`).**<br>- Use when constructing `@google/genai` calls with Gemini 2.5 Flash.<br>- Use when enforcing structured JSON output (`responseSchema`), zero-hallucination prompting, verbatim `evidence_quote` extraction, and deterministic numeric verification (`filterGroundedMetrics`). |
| **`pdf`** | **Stage 2: PDF Parsing & Text Extraction** | **Use during document ingestion & extraction (`server/extractor.js`).**<br>- Use when parsing raw Indian concall PDFs via `pdfjs-dist`.<br>- Helps with coordinate-aware block sorting (`(x, y)` coordinates to prevent multi-column jumbling), header/footer margin pruning, and handling 1-page link-only announcements (<200 words). |
| **`vercel-react-best-practices`** | **Stage 5: React Dashboard UI** | **Use during frontend development (`client/src/`).**<br>- Use when building the React 19 + Vite research desk.<br>- Guides custom WebSocket hooks (`useWebSocket` with auto-reconnect), high-frequency streaming state updates without frame drops, and component architecture. |
| **`frontend-design`** | **Institutional Visual Styling** | **Use when designing UI components & themes (`client/src/App.jsx`).**<br>- Guides the institutional financial desk dark aesthetic (`#0b0f19`), typography hierarchy, split-pane reading layouts (Structured Brief, Markdown, Raw JSON), and evidence quote callout boxes. |
| **`javascript-testing-patterns`** | **Server & API Testing** | **Use when writing unit & integration tests (`server/`).**<br>- Use for testing Express REST endpoints (`/api/filings`, `/api/health`, `/api/summaries/:id`), synchronous SQLite queries (`better-sqlite3` in WAL mode), and WebSocket event broadcasting. |
| **`webapp-testing`** | **End-to-End & WebSocket Testing** | **Use when verifying the full-stack user flow.**<br>- Use to verify the live pipeline flow: clicking *"Replay Demo Stream"* triggers real-time WebSocket events (`FILING_STATUS`, `NEW_SUMMARY`) and updates UI pills from `Discovered` ➔ `Extracted` ➔ `Summarizing` ➔ `Completed` without UI freezing. |

---

## 2. Active Plugins & MCP Tool Integrations

| Plugin / MCP Tool | Source | Purpose & Usage in this Project |
| :--- | :--- | :--- |
| **`gemini-api-docs` / MCP** | Google Developer SDKs | Query upstream `@google/genai` SDK documentation and typed schemas directly when implementing modern API calls in Node.js. |
| **`chrome-devtools` / Browser Agent** | Built-in Sidecar | Used for browser-driven end-to-end verification, inspecting live WebSocket network frames, and capturing visual screenshots of the React trading dashboard. |
| **`finosauras-mcp`** | `.agents/plugins/finosauras-mcp` | Local plugin containing project-specific utilities, custom prompt templates, and schema validators. |

---

## 3. Phase-to-Skill Mapping Matrix

Use this quick matrix to know which skills are involved in each execution phase:

```text
Phase 0: Setup, Database & Config
   └── Skills: gravitas, javascript-testing-patterns

Phase 1: Stage 1 — Watch & Ingest (NSE & BSE)
   └── Skills: gravitas, javascript-testing-patterns

Phase 2: Stage 2 — Coordinate-Aware PDF Extraction
   └── Skills: gravitas, pdf, javascript-testing-patterns

Phase 3: Stage 3 — AI Summarizer & Anti-Hallucination
   └── Skills: gravitas, gemini-api-dev, javascript-testing-patterns

Phase 4: Stage 4 — Real-Time Streaming & Express Server
   └── Skills: gravitas, javascript-testing-patterns, webapp-testing

Phase 5: Stage 5 — React UI & Full-Stack Integration
   └── Skills: gravitas, vercel-react-best-practices, frontend-design, webapp-testing
```
