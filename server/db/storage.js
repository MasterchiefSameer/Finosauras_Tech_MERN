const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS filings (
    id TEXT PRIMARY KEY,
    company_name TEXT NOT NULL,
    nse_symbol TEXT NOT NULL DEFAULT '',
    bse_scrip TEXT NOT NULL DEFAULT '',
    quarter TEXT NOT NULL DEFAULT '',
    call_date TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('NSE', 'BSE', 'DEMO')),
    source_url TEXT NOT NULL,
    pdf_path TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (
        status IN ('DISCOVERED', 'EXTRACTED', 'SUMMARIZING', 'COMPLETED', 'FAILED')
    ),
    error_message TEXT,
    discovered_at TIMESTAMP NOT NULL,
    processed_at TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_filings_dedup
    ON filings (call_date, nse_symbol, bse_scrip);

CREATE INDEX IF NOT EXISTS idx_filings_status
    ON filings (status, discovered_at DESC);

CREATE TABLE IF NOT EXISTS summaries (
    filing_id TEXT PRIMARY KEY REFERENCES filings(id) ON DELETE CASCADE,
    summary_json TEXT NOT NULL,
    summary_markdown TEXT NOT NULL,
    model_used TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL
);
`;

class Storage {
  constructor(dbPath) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      const parentDir = path.dirname(path.resolve(dbPath));
      if (!fs.existsSync(parentDir)) {
        fs.mkdirSync(parentDir, { recursive: true });
      }
    }

    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.init();
  }

  init() {
    this.db.exec(SCHEMA_SQL);
  }

  insertFiling(filing) {
    const record = {
      id: filing.id,
      company_name: filing.company_name,
      nse_symbol: filing.nse_symbol || '',
      bse_scrip: filing.bse_scrip || '',
      quarter: filing.quarter || '',
      call_date: filing.call_date,
      source: filing.source,
      source_url: filing.source_url,
      pdf_path: filing.pdf_path || '',
      status: filing.status || 'DISCOVERED',
      error_message: filing.error_message || null,
      discovered_at: filing.discovered_at || new Date().toISOString(),
      processed_at: filing.processed_at || null,
    };

    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO filings (
        id, company_name, nse_symbol, bse_scrip, quarter, call_date,
        source, source_url, pdf_path, status, error_message, discovered_at, processed_at
      ) VALUES (
        @id, @company_name, @nse_symbol, @bse_scrip, @quarter, @call_date,
        @source, @source_url, @pdf_path, @status, @error_message, @discovered_at, @processed_at
      )
    `);
    return stmt.run(record);
  }

  updateFilingStatus(id, status, errorOrOptions = null, maybeProcessedAt = null) {
    let errorMessage = null;
    let processedAt = maybeProcessedAt;
    let pdfPath = null;
    let quarter = null;

    if (errorOrOptions && typeof errorOrOptions === 'object') {
      errorMessage = errorOrOptions.errorMessage || errorOrOptions.error_message || null;
      processedAt = errorOrOptions.processedAt || errorOrOptions.processed_at || null;
      pdfPath = errorOrOptions.pdfPath || errorOrOptions.pdf_path || null;
      quarter = errorOrOptions.quarter || null;
    } else if (typeof errorOrOptions === 'string') {
      errorMessage = errorOrOptions;
    }

    if (!processedAt && (status === 'COMPLETED' || status === 'FAILED')) {
      processedAt = new Date().toISOString();
    }

    const stmt = this.db.prepare(`
      UPDATE filings
      SET status = ?,
          pdf_path = COALESCE(?, pdf_path),
          quarter = COALESCE(?, quarter),
          error_message = ?,
          processed_at = COALESCE(?, processed_at)
      WHERE id = ?
    `);
    return stmt.run(status, pdfPath, quarter, errorMessage, processedAt, id);
  }

  findDuplicateFiling({ call_date, nse_symbol = '', bse_scrip = '', date_window_days = 2 }) {
    if (!nse_symbol && !bse_scrip) {
      return null;
    }
    const stmt = this.db.prepare(`
      SELECT * FROM filings
      WHERE ABS(julianday(call_date) - julianday(?)) <= ?
        AND (
            (? != '' AND nse_symbol = ?)
            OR (? != '' AND bse_scrip = ?)
        )
      ORDER BY ABS(julianday(call_date) - julianday(?)) ASC
      LIMIT 1
    `);
    return stmt.get(
      call_date,
      date_window_days,
      nse_symbol,
      nse_symbol,
      bse_scrip,
      bse_scrip,
      call_date
    ) || null;
  }

  getFiling(id) {
    const stmt = this.db.prepare('SELECT * FROM filings WHERE id = ?');
    return stmt.get(id);
  }

  listFilings(limit = 50, status = null, symbol = null) {
    let query = 'SELECT * FROM filings WHERE 1=1';
    const params = [];

    if (status) {
      query += ' AND status = ?';
      params.push(status);
    }
    if (symbol) {
      query += ' AND (nse_symbol = ? OR bse_scrip = ?)';
      params.push(symbol, symbol);
    }

    query += ' ORDER BY discovered_at DESC LIMIT ?';
    params.push(limit);

    const stmt = this.db.prepare(query);
    return stmt.all(...params);
  }

  upsertSummary(summary) {
    const record = {
      filing_id: summary.filing_id,
      summary_json: typeof summary.summary_json === 'string'
        ? summary.summary_json
        : JSON.stringify(summary.summary_json),
      summary_markdown: summary.summary_markdown || '',
      model_used: summary.model_used || 'gemini-4-hydrogen',
      input_tokens: summary.input_tokens || 0,
      output_tokens: summary.output_tokens || 0,
      created_at: summary.created_at || new Date().toISOString(),
    };

    const stmt = this.db.prepare(`
      INSERT INTO summaries (
        filing_id, summary_json, summary_markdown, model_used,
        input_tokens, output_tokens, created_at
      ) VALUES (
        @filing_id, @summary_json, @summary_markdown, @model_used,
        @input_tokens, @output_tokens, @created_at
      )
      ON CONFLICT(filing_id) DO UPDATE SET
        summary_json = excluded.summary_json,
        summary_markdown = excluded.summary_markdown,
        model_used = excluded.model_used,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        created_at = excluded.created_at
    `);
    return stmt.run(record);
  }

  getSummary(filingId) {
    const stmt = this.db.prepare('SELECT * FROM summaries WHERE filing_id = ?');
    return stmt.get(filingId);
  }

  clearDemoFilings() {
    const stmt = this.db.prepare("DELETE FROM filings WHERE source = 'DEMO'");
    return stmt.run();
  }

  close() {
    this.db.close();
  }
}

module.exports = Storage;
