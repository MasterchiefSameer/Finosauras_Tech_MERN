function createFilingController({ storage }) {
  return {
    listFilings(req, res) {
      const limit = parseInt(req.query.limit, 10) || 50;
      const status = req.query.status || null;
      const symbol = req.query.symbol || null;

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
      res.json({
        filing,
        summary: summary ? JSON.parse(summary.summary_json) : null,
        summary_markdown: summary ? summary.summary_markdown : null,
      });
    },
  };
}

module.exports = createFilingController;
