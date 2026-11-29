const { WatcherIngester } = require('./watcher.service');
const { extractTranscriptFromPdf } = require('./extractor.service');
const { summarizeTranscript } = require('./summarizer.service');

class PipelineCoordinator {
  constructor({
    config,
    storage,
    wsManager,
    ingester = null,
    extractorFn = extractTranscriptFromPdf,
    summarizerFn = summarizeTranscript,
    enableLivePolling = true,
    lookbackDays = 90,
    maxDownloadsPerCycle = 3,
    maxSummariesPerCycle = 3,
  }) {
    this.config = config;
    this.storage = storage;
    this.wsManager = wsManager;
    this.ingester =
      ingester || (enableLivePolling ? new WatcherIngester({ storage, config }) : null);
    this.extractorFn = extractorFn;
    this.summarizerFn = summarizerFn;
    this.enableLivePolling = enableLivePolling;
    this.lookbackDays = lookbackDays;
    this.maxDownloadsPerCycle = maxDownloadsPerCycle;
    this.maxSummariesPerCycle = maxSummariesPerCycle;

    this.timer = null;
    this.isRunning = false;
    this.isCycleActive = false;
  }

  broadcastFilingState(filingId, extra = {}) {
    const filing = this.storage.getFiling(filingId);
    if (!filing) return null;
    this.wsManager.broadcast('FILING_STATUS', {
      filing_id: filingId,
      status: filing.status,
      company: filing.company_name,
      quarter: filing.quarter,
      filing,
      ...extra,
    });
    return filing;
  }

  async processFiling(filingRow) {
    const filingId = filingRow.id;

    try {
      const extraction = await this.extractorFn(filingRow.pdf_path);
      const resolvedQuarter = filingRow.quarter || extraction.detectedQuarter || '';

      this.storage.updateFilingStatus(filingId, 'EXTRACTED', {
        pdfPath: filingRow.pdf_path,
        quarter: resolvedQuarter,
      });
      const extractedFiling = this.broadcastFilingState(filingId, {
        num_pages: extraction.numPages,
        word_count: extraction.wordCount,
      });

      this.storage.updateFilingStatus(filingId, 'SUMMARIZING');
      const summarizingFiling = this.broadcastFilingState(filingId) || extractedFiling || filingRow;

      const summaryResult = await this.summarizerFn(
        {
          company_name: summarizingFiling.company_name,
          nse_symbol: summarizingFiling.nse_symbol,
          bse_scrip: summarizingFiling.bse_scrip,
          quarter: summarizingFiling.quarter,
          call_date: summarizingFiling.call_date,
        },
        extraction.taggedText || extraction.cleanedText,
        this.config.geminiApiKey,
        this.config.geminiModel
      );

      this.storage.upsertSummary({
        filing_id: filingId,
        summary_json: summaryResult.summaryJson,
        summary_markdown: summaryResult.summaryMarkdown,
        model_used: summaryResult.modelUsed,
        input_tokens: summaryResult.inputTokens,
        output_tokens: summaryResult.outputTokens,
        created_at: new Date().toISOString(),
      });

      this.storage.updateFilingStatus(filingId, 'COMPLETED', {
        processedAt: new Date().toISOString(),
      });
      const completedFiling = this.broadcastFilingState(filingId);

      this.wsManager.broadcast('NEW_SUMMARY', {
        filing_id: filingId,
        filing: completedFiling,
        summary: summaryResult.summary,
        summary_markdown: summaryResult.summaryMarkdown,
        model_used: summaryResult.modelUsed,
        input_tokens: summaryResult.inputTokens,
        output_tokens: summaryResult.outputTokens,
      });

      return true;
    } catch (err) {
      console.warn(`[Coordinator] Filing ${filingId} marked FAILED: ${err.message}`);
      this.storage.updateFilingStatus(filingId, 'FAILED', err.message);
      this.broadcastFilingState(filingId, { error: err.message });
      return false;
    }
  }

  async runCycleOnce() {
    if (this.isCycleActive) return 0;
    this.isCycleActive = true;

    try {
      if (this.enableLivePolling && this.ingester) {
        try {
          const newlyDiscovered = await this.ingester.pollOnce({
            lookbackDays: this.lookbackDays,
            maxDownloads: this.maxDownloadsPerCycle,
          });
          for (const row of newlyDiscovered) {
            this.broadcastFilingState(row.id);
          }
        } catch (pollErr) {
          console.warn(`[Coordinator] Stage 1 poll warning: ${pollErr.message}`);
        }
      }

      const pending = this.storage
        .listFilings(this.maxSummariesPerCycle, 'DISCOVERED', null)
        .reverse();

      let completedCount = 0;
      for (const row of pending) {
        if (!this.isRunning && this.timer === null && this.enableLivePolling) {
          // Stopped mid-cycle
          break;
        }
        const ok = await this.processFiling(row);
        if (ok) completedCount += 1;
      }

      return completedCount;
    } finally {
      this.isCycleActive = false;
    }
  }

  start() {
    if (this.isRunning) return;
    this.isRunning = true;

    const intervalMs = Math.max(15, this.config.pollIntervalSeconds || 30) * 1000;
    this.runCycleOnce().catch((err) => {
      console.error(`[Coordinator] Initial cycle error: ${err.message}`);
    });

    this.timer = setInterval(() => {
      if (!this.isRunning) return;
      this.runCycleOnce().catch((err) => {
        console.error(`[Coordinator] Cycle error: ${err.message}`);
      });
    }, intervalMs);
  }

  stop() {
    this.isRunning = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

module.exports = PipelineCoordinator;
