const { GoogleGenAI } = require('@google/genai');

const CANONICAL_CONCALL_SCHEMA = {
  type: "object",
  properties: {
    company_name: { type: "string" },
    nse_symbol: { type: "string" },
    bse_scrip: { type: "string" },
    quarter: { type: "string", nullable: true },
    call_date: { type: "string" },
    overall_sentiment: {
      type: "string",
      enum: ["positive", "neutral", "cautious", "negative"],
    },
    tldr: { type: "string" },
    management_commentary: {
      type: "array",
      items: { type: "string" },
    },
    key_metrics: {
      type: "array",
      items: {
        type: "object",
        properties: {
          metric_name: { type: "string" },
          reported_value: { type: "string" },
          period: { type: "string", nullable: true },
          yoy_change: { type: "string", nullable: true },
          qoq_change: { type: "string", nullable: true },
          evidence_quote: { type: "string" },
        },
        required: ["metric_name", "reported_value", "evidence_quote"],
      },
    },
    guidance: {
      type: "array",
      items: {
        type: "object",
        properties: {
          topic: { type: "string" },
          statement: { type: "string" },
          target_range_or_value: { type: "string", nullable: true },
          timeframe: { type: "string", nullable: true },
          evidence_quote: { type: "string" },
        },
        required: ["topic", "statement", "evidence_quote"],
      },
    },
    segment_performance: {
      type: "array",
      items: {
        type: "object",
        properties: {
          segment_name: { type: "string" },
          performance_summary: { type: "string" },
          reported_metric: { type: "string", nullable: true },
        },
        required: ["segment_name", "performance_summary"],
      },
    },
    notable_qa: {
      type: "array",
      items: {
        type: "object",
        properties: {
          analyst_name_or_firm: { type: "string" },
          question_topic: { type: "string" },
          question_summary: { type: "string" },
          management_answer: { type: "string" },
        },
        required: ["analyst_name_or_firm", "question_topic", "question_summary", "management_answer"],
      },
    },
    risks_and_headwinds: {
      type: "array",
      items: { type: "string" },
    },
  },
  required: [
    "company_name",
    "nse_symbol",
    "bse_scrip",
    "call_date",
    "overall_sentiment",
    "tldr",
    "management_commentary",
    "key_metrics",
    "guidance",
    "segment_performance",
    "notable_qa",
    "risks_and_headwinds",
  ],
};

const SYSTEM_PROMPT = `You are a world-class financial research analyst specializing in Indian listed equities.
Your task is to produce an authoritative, faithful, and strictly grounded concall summary from an earnings call transcript.

NON-NEGOTIABLE ZERO-HALLUCINATION RULES:
1. Strict Grounding: Every claim, metric, and percentage must be explicitly stated in the transcript.
2. Evidence Quotes: Every financial metric and guidance item MUST include a verbatim evidence_quote from the transcript.
3. No Guesses: If guidance is not provided or management states they do not give guidance (e.g., TCS policy), return an empty guidance array [].
4. Return valid JSON strictly adhering to the schema.`;

/**
 * Deterministic grounding verifier: ensures every number reported in a metric
 * actually appears in the transcript text, dropping fabricated figures.
 */
function filterGroundedMetrics(metrics, transcriptText) {
  if (!Array.isArray(metrics)) return [];
  const normalizedText = transcriptText.replace(/[,\s]/g, '');

  return metrics.filter((m) => {
    if (!m || !m.reported_value) return false;
    // Extract digit sequences (e.g., "73,188" -> "73188", "24%" -> "24")
    const digits = (m.reported_value.match(/\d+(?:\.\d+)?/g) || []).map((d) => d.replace(/[,\s]/g, ''));
    if (digits.length === 0) return true;
    return digits.every((d) => normalizedText.includes(d));
  });
}

/**
 * Generate human-readable Markdown summary matching Finosauras requirements.
 */
function generateMarkdownSummary(summary) {
  const sentimentEmoji = {
    positive: '🟢 Positive',
    neutral: '⚪ Neutral',
    cautious: '🟡 Cautious',
    negative: '🔴 Negative',
  }[summary.overall_sentiment] || summary.overall_sentiment;

  let md = `# ${summary.company_name} (${summary.nse_symbol || 'BSE'} / ${summary.bse_scrip || 'NSE'}) — ${summary.quarter || 'Earnings Call'}\n\n`;
  md += `**Call Date:** ${summary.call_date} | **Management Tone:** ${sentimentEmoji}\n\n`;
  md += `## TL;DR\n${summary.tldr}\n\n`;

  md += `## Key Management Commentary\n`;
  (summary.management_commentary || []).forEach((item) => {
    md += `- ${item}\n`;
  });
  md += '\n';

  if (summary.key_metrics && summary.key_metrics.length > 0) {
    md += `## Financial & Operational Metrics\n\n`;
    md += `| Metric | Reported Value | Period | YoY Change | QoQ Change | Verbatim Evidence |\n`;
    md += `| :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    summary.key_metrics.forEach((m) => {
      md += `| **${m.metric_name}** | ${m.reported_value} | ${m.period || '-'} | ${m.yoy_change || '-'} | ${m.qoq_change || '-'} | *"${m.evidence_quote}"* |\n`;
    });
    md += '\n';
  }

  if (summary.guidance && summary.guidance.length > 0) {
    md += `## Guidance & Forward Outlook\n`;
    summary.guidance.forEach((g) => {
      md += `- **${g.topic}**: ${g.statement} *(Target: ${g.target_range_or_value || 'N/A'}, Horizon: ${g.timeframe || 'N/A'})*\n  > *"${g.evidence_quote}"*\n`;
    });
    md += '\n';
  } else {
    md += `## Guidance & Forward Outlook\n*No forward guidance was issued on this call (or company maintains a non-guidance policy).*\n\n`;
  }

  if (summary.segment_performance && summary.segment_performance.length > 0) {
    md += `## Segment & Vertical Performance\n`;
    summary.segment_performance.forEach((s) => {
      md += `- **${s.segment_name}**: ${s.performance_summary} ${s.reported_metric ? `(${s.reported_metric})` : ''}\n`;
    });
    md += '\n';
  }

  if (summary.notable_qa && summary.notable_qa.length > 0) {
    md += `## Notable Analyst Q&A\n`;
    summary.notable_qa.forEach((qa, idx) => {
      md += `### ${idx + 1}. ${qa.question_topic} (${qa.analyst_name_or_firm})\n`;
      md += `**Question:** ${qa.question_summary}\n\n`;
      md += `**Management Answer:** ${qa.management_answer}\n\n`;
    });
  }

  if (summary.risks_and_headwinds && summary.risks_and_headwinds.length > 0) {
    md += `## Key Risks & Headwinds Flagged\n`;
    summary.risks_and_headwinds.forEach((risk) => {
      md += `- ${risk}\n`;
    });
    md += '\n';
  }

  return md;
}

/**
 * Summarize transcript using Gemini API with structured JSON output.
 */
async function summarizeTranscript(company, transcriptText, apiKey, modelName = 'gemini-2.5-flash') {
  const ai = new GoogleGenAI({ apiKey });

  const prompt = `Summarize the following concall transcript for:
Company: ${company.company_name}
NSE Symbol: ${company.nse_symbol || ''}
BSE Scrip: ${company.bse_scrip || ''}
Quarter: ${company.quarter || 'Q2 FY27'}
Call Date: ${company.call_date || '2026-10-14'}

TRANSCRIPT TEXT:
${transcriptText.substring(0, 120000)}
`;

  const response = await ai.models.generateContent({
    model: modelName,
    contents: prompt,
    config: {
      systemInstruction: SYSTEM_PROMPT,
      responseMimeType: "application/json",
      responseSchema: CANONICAL_CONCALL_SCHEMA,
    },
  });

  const rawJson = response.text;
  const parsed = JSON.parse(rawJson);

  // Apply deterministic grounding verifier
  parsed.key_metrics = filterGroundedMetrics(parsed.key_metrics, transcriptText);
  const markdown = generateMarkdownSummary(parsed);

  return {
    summary: parsed,
    summaryJson: JSON.stringify(parsed, null, 2),
    summaryMarkdown: markdown,
    modelUsed: modelName,
    inputTokens: response.usageMetadata?.promptTokenCount || 0,
    outputTokens: response.usageMetadata?.candidatesTokenCount || 0,
  };
}

module.exports = {
  CANONICAL_CONCALL_SCHEMA,
  filterGroundedMetrics,
  generateMarkdownSummary,
  summarizeTranscript,
};
