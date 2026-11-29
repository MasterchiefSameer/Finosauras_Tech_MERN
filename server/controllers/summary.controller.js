function createSummaryController({ storage }) {
  return {
    getSummaryByFilingId(req, res) {
      const summary = storage.getSummary(req.params.id);
      if (!summary) {
        return res.status(404).json({ error: `Summary for filing ${req.params.id} not found` });
      }

      let parsedSummary = null;
      try {
        parsedSummary =
          typeof summary.summary_json === 'string'
            ? JSON.parse(summary.summary_json)
            : summary.summary_json;
      } catch (_err) {
        return res.status(500).json({ error: `Stored summary JSON for ${req.params.id} is invalid` });
      }

      return res.json({
        filing_id: summary.filing_id,
        summary: parsedSummary,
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
