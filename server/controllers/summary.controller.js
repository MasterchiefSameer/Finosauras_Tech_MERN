function createSummaryController({ storage }) {
  return {
    getSummaryByFilingId(req, res) {
      const summary = storage.getSummary(req.params.id);
      if (!summary) {
        return res.status(404).json({ error: `Summary for filing ${req.params.id} not found` });
      }

      res.json({
        filing_id: summary.filing_id,
        summary: JSON.parse(summary.summary_json),
        summary_markdown: summary.summary_markdown,
        model_used: summary.model_used,
        input_tokens: summary.input_tokens,
        output_tokens: summary.output_tokens,
        created_at: summary.created_at,
      });
    },
  };
}

module.exports = createSummaryController;
