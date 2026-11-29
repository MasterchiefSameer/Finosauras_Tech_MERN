const fs = require('fs');
const path = require('path');
const { extractTranscriptFromPdf } = require('./extractor.service');
const {
  validateConcallSummary,
  filterGroundedMetrics,
  filterGroundedGuidance,
  generateMarkdownSummary,
  summarizeTranscript,
} = require('./summarizer.service');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class DemoRunner {
  constructor(
    storage,
    wsManager,
    config,
    {
      stepDelayMs = 450,
      liveLlm = false,
      extractorFn = extractTranscriptFromPdf,
      summarizerFn = summarizeTranscript,
    } = {}
  ) {
    this.storage = storage;
    this.wsManager = wsManager;
    this.config = config;
    this.stepDelayMs = stepDelayMs;
    this.liveLlm = liveLlm;
    this.extractorFn = extractorFn;
    this.summarizerFn = summarizerFn;
    this.samplesDir = config.samplesDir || path.resolve(this.config.dataDir, 'samples');
    this.sampleOutputsDir = path.resolve(this.config.dataDir, 'sample_outputs');
    this.isReplaying = false;
  }

  broadcastFilingStatus(filingId, extra = {}) {
    const filing = this.storage.getFiling(filingId);
    if (!filing) return;
    this.wsManager.broadcast('FILING_STATUS', {
      filing_id: filingId,
      status: filing.status,
      company: filing.company_name,
      quarter: filing.quarter,
      filing,
      ...extra,
    });
  }

  resolveSamplePaths(item) {
    const jsonFromManifest = item.sample_json_path
      ? path.resolve(this.config.projectRoot, item.sample_json_path)
      : null;
    const fallbackJson = path.join(
      this.sampleOutputsDir,
      `${String(item.nse_symbol || '').toLowerCase()}_q2_fy27.json`
    );
    const jsonPath =
      jsonFromManifest && fs.existsSync(jsonFromManifest) ? jsonFromManifest : fallbackJson;
    const mdPath = jsonPath.replace(/\.json$/i, '.md');
    return { jsonPath, mdPath };
  }

  async runDemoPlayback() {
    if (this.isReplaying) {
      return { started: false, reason: 'already_running', completed: 0 };
    }

    this.isReplaying = true;
    try {
      const manifestPath = path.join(this.samplesDir, 'manifest.json');
      if (!fs.existsSync(manifestPath)) {
        console.warn(`[DemoRunner] No manifest found at ${manifestPath}`);
        return { started: false, reason: 'missing_manifest', completed: 0 };
      }

      const items = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      console.log(`[DemoRunner] Starting demo replay for ${items.length} companies...`);

      if (typeof this.storage.clearDemoFilings === 'function') {
        this.storage.clearDemoFilings();
      }
      this.wsManager.broadcast('DEMO_RESET', { count: items.length });

      // Stage 1: Insert all demo filings as DISCOVERED upfront so the queue populates immediately
      const stagedItems = [];
      for (const item of items) {
        const pdfPath = path.join(this.samplesDir, item.pdf_filename);
        if (!fs.existsSync(pdfPath)) {
          console.warn(`[DemoRunner] Missing sample PDF at ${pdfPath}; skipping.`);
          continue;
        }

        const filing = {
          id: item.id,
          company_name: item.company_name,
          nse_symbol: item.nse_symbol || '',
          bse_scrip: item.bse_scrip || '',
          quarter: item.quarter || '',
          call_date: item.call_date,
          source: 'DEMO',
          source_url: `sample://${item.pdf_filename}`,
          pdf_path: pdfPath,
          status: 'DISCOVERED',
          error_message: null,
          discovered_at: new Date().toISOString(),
          processed_at: null,
        };

        this.storage.insertFiling(filing);
        this.broadcastFilingStatus(item.id);
        stagedItems.push({ item, pdfPath });
      }

      let completedCount = 0;

      for (const { item, pdfPath } of stagedItems) {
        const filingId = item.id;
        if (this.stepDelayMs > 0) await sleep(this.stepDelayMs);

        try {
          // Stage 2: Coordinate-aware PDF extraction
          const extraction = await this.extractorFn(pdfPath);
          const resolvedQuarter = item.quarter || extraction.detectedQuarter || '';
          this.storage.updateFilingStatus(filingId, 'EXTRACTED', {
            pdfPath,
            quarter: resolvedQuarter,
          });
          this.broadcastFilingStatus(filingId, {
            num_pages: extraction.numPages,
            word_count: extraction.wordCount,
          });

          if (this.stepDelayMs > 0) await sleep(this.stepDelayMs);

          // Stage 3: Grounded summarization (offline verified sample cache or live Gemini)
          this.storage.updateFilingStatus(filingId, 'SUMMARIZING');
          this.broadcastFilingStatus(filingId);

          if (this.stepDelayMs > 0) await sleep(this.stepDelayMs);

          let summaryData;
          const { jsonPath, mdPath } = this.resolveSamplePaths(item);

          if (!this.liveLlm && fs.existsSync(jsonPath)) {
            const rawParsed = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
            const validated = validateConcallSummary(rawParsed, item);
            validated.key_metrics = filterGroundedMetrics(
              validated.key_metrics,
              extraction.cleanedText
            );
            validated.guidance = filterGroundedGuidance(
              validated.guidance,
              extraction.cleanedText
            );

            const summaryJson = JSON.stringify(validated, null, 2);
            const summaryMarkdown = fs.existsSync(mdPath)
              ? fs.readFileSync(mdPath, 'utf-8')
              : generateMarkdownSummary(validated);

            summaryData = {
              summary: validated,
              summaryJson,
              summaryMarkdown,
              modelUsed: 'gemini-4-hydrogen (offline-verified)',
              inputTokens: Math.max(1200, Math.round(extraction.cleanedText.length / 4)),
              outputTokens: Math.max(400, Math.round(summaryJson.length / 4)),
            };
          } else {
            summaryData = await this.summarizerFn(
              item,
              extraction.cleanedText,
              this.config.geminiApiKey,
              this.config.geminiModel
            );
          }

          this.storage.upsertSummary({
            filing_id: filingId,
            summary_json: summaryData.summaryJson,
            summary_markdown: summaryData.summaryMarkdown,
            model_used: summaryData.modelUsed,
            input_tokens: summaryData.inputTokens,
            output_tokens: summaryData.outputTokens,
            created_at: new Date().toISOString(),
          });

          this.storage.updateFilingStatus(filingId, 'COMPLETED', {
            processedAt: new Date().toISOString(),
          });
          this.broadcastFilingStatus(filingId);

          this.wsManager.broadcast('NEW_SUMMARY', {
            filing_id: filingId,
            filing: this.storage.getFiling(filingId),
            summary: summaryData.summary,
            summary_markdown: summaryData.summaryMarkdown,
            model_used: summaryData.modelUsed,
            input_tokens: summaryData.inputTokens,
            output_tokens: summaryData.outputTokens,
          });

          completedCount += 1;
          console.log(`[DemoRunner] Completed ${item.company_name} (${item.nse_symbol})`);
        } catch (err) {
          console.error(`[DemoRunner] Failed processing ${filingId}: ${err.message}`);
          this.storage.updateFilingStatus(filingId, 'FAILED', err.message);
          this.broadcastFilingStatus(filingId, { error: err.message });
        }
      }

      return { started: true, completed: completedCount };
    } finally {
      this.isReplaying = false;
    }
  }
}

module.exports = DemoRunner;
