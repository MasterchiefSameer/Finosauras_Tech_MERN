function safeParseJson(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch (_err) {
    return null;
  }
}

function createFilingController({ storage }) {
  return {
    listFilings(req, res) {
      const parsedLimit = parseInt(req.query.limit, 10);
      const limit = Number.isFinite(parsedLimit)
        ? Math.min(Math.max(parsedLimit, 1), 500)
        : 50;
      const status = req.query.status ? String(req.query.status).trim().toUpperCase() : null;
      const symbol = req.query.symbol ? String(req.query.symbol).trim().toUpperCase() : null;

      const filings = storage.listFilings(limit, status, symbol);
      res.json({
        count: filings.length,
        filings,
      });
    },

    getFilingById(req, res) {
      const filing = storage.getFiling(req.params.id);
      if (!filing) {
        return res.status(404).json({ error: `Filing ${req.params.id} not found` });
      }

      const summary = storage.getSummary(req.params.id);
      return res.json({
        filing,
        summary: summary ? safeParseJson(summary.summary_json) : null,
        summary_markdown: summary ? summary.summary_markdown : null,
        model_used: summary ? summary.model_used : null,
        input_tokens: summary ? summary.input_tokens : 0,
        output_tokens: summary ? summary.output_tokens : 0,
      });
    },
  };
}

module.exports = createFilingController;
