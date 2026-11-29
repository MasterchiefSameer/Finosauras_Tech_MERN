const { GoogleGenAI } = require('@google/genai');
const defaultConfig = require('../config');

const SINGLE_PASS_MAX_CHARS = 140000;
const MAP_CHUNK_TARGET_CHARS = 90000;

const GEMINI_FALLBACK_CASCADE = [
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
];

const VALID_SENTIMENTS = new Set(['positive', 'neutral', 'cautious', 'negative']);

const NULLABLE_STRING_SCHEMA = {
  anyOf: [{ type: 'string' }, { type: 'null' }],
};

const FINANCIAL_METRIC_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    metric_name: { type: 'string' },
    reported_value: { type: 'string' },
    period: NULLABLE_STRING_SCHEMA,
    yoy_change: NULLABLE_STRING_SCHEMA,
    qoq_change: NULLABLE_STRING_SCHEMA,
    evidence_quote: { type: 'string' },
  },
  required: ['metric_name', 'reported_value', 'evidence_quote'],
};

const GUIDANCE_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string' },
    statement: { type: 'string' },
    target_range_or_value: NULLABLE_STRING_SCHEMA,
    timeframe: NULLABLE_STRING_SCHEMA,
    evidence_quote: { type: 'string' },
  },
  required: ['topic', 'statement', 'evidence_quote'],
};

const SEGMENT_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    segment_name: { type: 'string' },
    performance_summary: { type: 'string' },
    reported_metric: NULLABLE_STRING_SCHEMA,
  },
  required: ['segment_name', 'performance_summary'],
};

const QA_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    analyst_name_or_firm: { type: 'string' },
    question_topic: { type: 'string' },
    question_summary: { type: 'string' },
    management_answer: { type: 'string' },
  },
  required: ['analyst_name_or_firm', 'question_topic', 'question_summary', 'management_answer'],
};

const CANONICAL_CONCALL_SCHEMA = {
  type: 'object',
  properties: {
    company_name: { type: 'string' },
    nse_symbol: { type: 'string' },
    bse_scrip: { type: 'string' },
    quarter: NULLABLE_STRING_SCHEMA,
    call_date: { type: 'string' },
    overall_sentiment: {
      type: 'string',
      enum: ['positive', 'neutral', 'cautious', 'negative'],
    },
    tldr: { type: 'string' },
    management_commentary: {
      type: 'array',
      items: { type: 'string' },
    },
    key_metrics: {
      type: 'array',
      items: FINANCIAL_METRIC_ITEM_SCHEMA,
    },
    guidance: {
      type: 'array',
      items: GUIDANCE_ITEM_SCHEMA,
    },
    segment_performance: {
      type: 'array',
      items: SEGMENT_ITEM_SCHEMA,
    },
    notable_qa: {
      type: 'array',
      items: QA_ITEM_SCHEMA,
    },
    risks_and_headwinds: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: [
    'company_name',
    'nse_symbol',
    'bse_scrip',
    'call_date',
    'overall_sentiment',
    'tldr',
    'management_commentary',
    'key_metrics',
    'guidance',
    'segment_performance',
    'notable_qa',
    'risks_and_headwinds',
  ],
};

const CHUNK_EXTRACTION_SCHEMA = {
  type: 'object',
  properties: {
    key_points: { type: 'array', items: { type: 'string' } },
    key_metrics: { type: 'array', items: FINANCIAL_METRIC_ITEM_SCHEMA },
    guidance: { type: 'array', items: GUIDANCE_ITEM_SCHEMA },
    segment_performance: { type: 'array', items: SEGMENT_ITEM_SCHEMA },
    notable_qa: { type: 'array', items: QA_ITEM_SCHEMA },
    risks_and_headwinds: { type: 'array', items: { type: 'string' } },
  },
  required: [
    'key_points',
    'key_metrics',
    'guidance',
    'segment_performance',
    'notable_qa',
    'risks_and_headwinds',
  ],
};

const SYSTEM_PROMPT = `You are an institutional Indian equity research analyst at Finosauras.
Your sole job is to extract a 100% transcript-grounded structured summary of an earnings call.

NON-NEGOTIABLE ZERO-HALLUCINATION RULES:
1. STRICT GROUNDING ONLY: Every metric, growth rate, margin, currency value (INR / Rs / ₹ / $ / crore / million), guidance, segment highlight, risk, and Q&A point MUST come directly from the provided transcript text.
2. NEVER EXTRAPOLATE OR CALCULATE: Never compute implied YoY/QoQ deltas, ratios, or totals yourself. If yoy_change, qoq_change, period, target_range_or_value, timeframe, or reported_metric is not explicitly spoken in the transcript, set it to null.
3. RESPECT NON-GUIDANCE: If management states they do not provide formal quantitative revenue or earnings guidance (e.g., TCS policy), do NOT invent targets; return an empty guidance array [] or include only explicitly spoken qualitative outlook with target_range_or_value set to null.
4. VERBATIM EVIDENCE QUOTES: Every key_metrics and guidance entry MUST contain a short verbatim evidence_quote copied directly from the transcript proving the number or statement exists.
5. SPEAKER FIDELITY: Attribute management_commentary and guidance only to Management speakers, and notable_qa questions to Analyst questioners paired with Management's actual answers.`;

const NUMBER_TOKEN_RE = /\d+(?:,\d+)*(?:\.\d+)?/g;
const FISCAL_PERIOD_TAG_RE =
  /\b(?:(?:Q[1-4]|H[1-2])\s*(?:['’\-]?\s*(?:FY\s*)?\d{2,4})?|FY\s*['’]?\d{2,4})\b/gi;

class SummarizerError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SummarizerError';
  }
}

function resolveGeminiModel(modelName) {
  if (typeof defaultConfig.resolveGeminiModel === 'function') {
    return defaultConfig.resolveGeminiModel(modelName);
  }
  const cleaned = String(modelName || '').trim();
  if (!cleaned || /^gemini-(1\.5|2\.0|2\.5)/i.test(cleaned)) {
    return 'gemini-4-hydrogen';
  }
  return cleaned;
}

/**
 * Strip thousand-separator commas strictly between digits (e.g. "1,61,000" -> "161000")
 * without collapsing spaces, so adjacent words/numbers never merge into false matches.
 */
function normalizeThousandCommas(text = '') {
  return String(text || '')
    .toLowerCase()
    .replace(/(?<=\d),(?=\d)/g, '');
}

function extractNumericTokens(text = '', { stripFiscalTags = false } = {}) {
  const source = stripFiscalTags
    ? String(text || '').replace(FISCAL_PERIOD_TAG_RE, ' ')
    : String(text || '');
  const matches = source.match(NUMBER_TOKEN_RE) || [];
  return matches.map((token) => token.replace(/,/g, ''));
}

function isAllNumericTokensGrounded(valueStr, normalizedTranscript, { stripFiscalTags = false } = {}) {
  const tokens = extractNumericTokens(valueStr, { stripFiscalTags });
  if (tokens.length === 0) return true;
  return tokens.every((token) => normalizedTranscript.includes(token));
}

function isMetricGrounded(metric, transcriptText, preNormalizedTranscript = null) {
  if (!metric || typeof metric !== 'object') return false;
  const reportedValue = String(metric.reported_value || '').trim();
  const evidenceQuote = String(metric.evidence_quote || '').trim();
  if (!reportedValue || !evidenceQuote) return false;

  const normTranscript = preNormalizedTranscript ?? normalizeThousandCommas(transcriptText);
  const valueNumbers = extractNumericTokens(reportedValue, { stripFiscalTags: false });

  if (valueNumbers.length === 0) {
    const collapsedQuote = normalizeThousandCommas(evidenceQuote).replace(/\s+/g, ' ').slice(0, 40);
    const collapsedTranscript = normTranscript.replace(/\s+/g, ' ');
    return collapsedQuote.length > 0 && collapsedTranscript.includes(collapsedQuote);
  }

  return valueNumbers.every((num) => normTranscript.includes(num));
}

/**
 * Deterministic grounding verifier: ensures every number reported in a metric
 * actually appears in the transcript text, dropping fabricated figures and
 * clearing any ungrounded YoY/QoQ delta numbers.
 */
function filterGroundedMetrics(metrics, transcriptText) {
  if (!Array.isArray(metrics) || !transcriptText) return [];
  const normTranscript = normalizeThousandCommas(transcriptText);

  const verified = [];
  for (const metric of metrics) {
    if (!isMetricGrounded(metric, transcriptText, normTranscript)) {
      continue;
    }

    const sanitized = { ...metric };
    if (
      sanitized.yoy_change &&
      !isAllNumericTokensGrounded(sanitized.yoy_change, normTranscript, { stripFiscalTags: true })
    ) {
      sanitized.yoy_change = null;
    }
    if (
      sanitized.qoq_change &&
      !isAllNumericTokensGrounded(sanitized.qoq_change, normTranscript, { stripFiscalTags: true })
    ) {
      sanitized.qoq_change = null;
    }
    verified.push(sanitized);
  }

  return verified;
}

/**
 * Deterministic grounding verifier for forward guidance items: requires a verbatim
 * evidence_quote and drops items whose quantitative target_range_or_value is absent from text.
 */
function filterGroundedGuidance(guidance, transcriptText) {
  if (!Array.isArray(guidance) || !transcriptText) return [];
  const normTranscript = normalizeThousandCommas(transcriptText);

  return guidance.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    const topic = String(item.topic || '').trim();
    const statement = String(item.statement || '').trim();
    const evidenceQuote = String(item.evidence_quote || '').trim();
    if (!topic || !statement || !evidenceQuote) return false;

    if (item.target_range_or_value) {
      return isAllNumericTokensGrounded(item.target_range_or_value, normTranscript, {
        stripFiscalTags: true,
      });
    }
    return true;
  });
}

function toNullableString(val) {
  if (val === null || val === undefined) return null;
  const trimmed = String(val).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validateConcallSummary(rawObj, fallbackMeta = {}) {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    throw new SummarizerError('LLM output is not a JSON object');
  }

  const companyName = String(rawObj.company_name || fallbackMeta.company_name || '').trim();
  const nseSymbol = String(
    rawObj.nse_symbol !== undefined ? rawObj.nse_symbol : fallbackMeta.nse_symbol || ''
  ).trim();
  const bseScrip = String(
    rawObj.bse_scrip !== undefined ? rawObj.bse_scrip : fallbackMeta.bse_scrip || ''
  ).trim();
  const callDate = String(rawObj.call_date || fallbackMeta.call_date || '').trim();
  const quarter = toNullableString(
    rawObj.quarter !== undefined ? rawObj.quarter : fallbackMeta.quarter
  );
  const sentiment = String(rawObj.overall_sentiment || '').trim().toLowerCase();
  const tldr = String(rawObj.tldr || '').trim();

  if (!companyName) throw new SummarizerError('Validated summary missing company_name');
  if (!callDate) throw new SummarizerError('Validated summary missing call_date');
  if (!VALID_SENTIMENTS.has(sentiment)) {
    throw new SummarizerError(`Invalid overall_sentiment: "${rawObj.overall_sentiment}"`);
  }
  if (!tldr) throw new SummarizerError('Validated summary missing tldr');

  const arrayFields = [
    'management_commentary',
    'key_metrics',
    'guidance',
    'segment_performance',
    'notable_qa',
    'risks_and_headwinds',
  ];
  for (const field of arrayFields) {
    if (!Array.isArray(rawObj[field])) {
      throw new SummarizerError(`Validated summary field "${field}" must be an array`);
    }
  }

  return {
    company_name: companyName,
    nse_symbol: nseSymbol,
    bse_scrip: bseScrip,
    quarter,
    call_date: callDate,
    overall_sentiment: sentiment,
    tldr,
    management_commentary: rawObj.management_commentary
      .map((s) => String(s || '').trim())
      .filter(Boolean),
    key_metrics: rawObj.key_metrics
      .filter((m) => m && typeof m === 'object')
      .map((m) => ({
        metric_name: String(m.metric_name || '').trim(),
        reported_value: String(m.reported_value || '').trim(),
        period: toNullableString(m.period),
        yoy_change: toNullableString(m.yoy_change),
        qoq_change: toNullableString(m.qoq_change),
        evidence_quote: String(m.evidence_quote || '').trim(),
      }))
      .filter((m) => m.metric_name && m.reported_value && m.evidence_quote),
    guidance: rawObj.guidance
      .filter((g) => g && typeof g === 'object')
      .map((g) => ({
        topic: String(g.topic || '').trim(),
        statement: String(g.statement || '').trim(),
        target_range_or_value: toNullableString(g.target_range_or_value),
        timeframe: toNullableString(g.timeframe),
        evidence_quote: String(g.evidence_quote || '').trim(),
      }))
      .filter((g) => g.topic && g.statement && g.evidence_quote),
    segment_performance: rawObj.segment_performance
      .filter((s) => s && typeof s === 'object')
      .map((s) => ({
        segment_name: String(s.segment_name || '').trim(),
        performance_summary: String(s.performance_summary || '').trim(),
        reported_metric: toNullableString(s.reported_metric),
      }))
      .filter((s) => s.segment_name && s.performance_summary),
    notable_qa: rawObj.notable_qa
      .filter((q) => q && typeof q === 'object')
      .map((q) => ({
        analyst_name_or_firm: String(q.analyst_name_or_firm || 'Analyst').trim(),
        question_topic: String(q.question_topic || '').trim(),
        question_summary: String(q.question_summary || '').trim(),
        management_answer: String(q.management_answer || '').trim(),
      }))
      .filter((q) => q.question_topic && q.question_summary && q.management_answer),
    risks_and_headwinds: rawObj.risks_and_headwinds
      .map((r) => String(r || '').trim())
      .filter(Boolean),
  };
}

function escapeTableCell(value) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return '—';
  }
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

/**
 * Render institutional GFM Markdown strictly from a validated Finosauras summary object.
 */
function generateMarkdownSummary(summary) {
  const tickers =
    [summary.nse_symbol, summary.bse_scrip].filter(Boolean).join(' / ') || 'Listed Equity';
  const quarterTag = summary.quarter || 'Earnings Concall';
  const sentimentBadge = String(summary.overall_sentiment || 'neutral').toUpperCase();

  const lines = [
    `# ${summary.company_name} (${tickers}) — ${quarterTag}`,
    '',
    `**Call / Filing Date:** \`${summary.call_date}\` | **Management Tone:** \`${sentimentBadge}\``,
    '',
    '## TL;DR',
    String(summary.tldr || '').trim(),
    '',
    '## Key Financial & Operational Metrics',
  ];

  if (Array.isArray(summary.key_metrics) && summary.key_metrics.length > 0) {
    lines.push(
      '| Metric | Reported Value | YoY Change | QoQ Change | Period |',
      '| :--- | :--- | :--- | :--- | :--- |'
    );
    for (const m of summary.key_metrics) {
      lines.push(
        `| ${escapeTableCell(m.metric_name)} | **${escapeTableCell(m.reported_value)}** | ${escapeTableCell(m.yoy_change)} | ${escapeTableCell(m.qoq_change)} | ${escapeTableCell(m.period)} |`
      );
    }
  } else {
    lines.push('_No explicit quantitative metrics stated in the transcript._');
  }

  lines.push('', '## Management Guidance & Outlook');
  if (Array.isArray(summary.guidance) && summary.guidance.length > 0) {
    for (const g of summary.guidance) {
      const targetSuffix = g.target_range_or_value ? ` (\`${g.target_range_or_value}\`)` : '';
      const horizonSuffix = g.timeframe ? ` [${g.timeframe}]` : '';
      lines.push(`- **${g.topic}${horizonSuffix}:** ${g.statement}${targetSuffix}`);
      if (g.evidence_quote) {
        lines.push(`  > *"${String(g.evidence_quote).replace(/\r?\n/g, ' ').trim()}"*`);
      }
    }
  } else {
    lines.push('_No formal quantitative guidance stated on the call._');
  }

  lines.push('', '## Management Commentary');
  if (Array.isArray(summary.management_commentary) && summary.management_commentary.length > 0) {
    for (const point of summary.management_commentary) {
      lines.push(`- ${String(point).trim()}`);
    }
  } else {
    lines.push('_No prepared management commentary captured._');
  }

  lines.push('', '## Segment & Vertical Performance');
  if (Array.isArray(summary.segment_performance) && summary.segment_performance.length > 0) {
    for (const seg of summary.segment_performance) {
      const metricTag = seg.reported_metric ? ` (\`${seg.reported_metric}\`)` : '';
      lines.push(`- **${seg.segment_name}${metricTag}:** ${seg.performance_summary}`);
    }
  } else {
    lines.push('_No standalone segment breakdown discussed._');
  }

  lines.push('', '## Notable Analyst Q&A');
  if (Array.isArray(summary.notable_qa) && summary.notable_qa.length > 0) {
    summary.notable_qa.forEach((qa, idx) => {
      lines.push(
        `### ${idx + 1}. ${qa.question_topic} — _${qa.analyst_name_or_firm}_`,
        `- **Question:** ${qa.question_summary}`,
        `- **Management Answer:** ${qa.management_answer}`,
        ''
      );
    });
  } else {
    lines.push('_No Q&A exchanges recorded in this transcript._', '');
  }

  lines.push('## Key Risks & Headwinds');
  if (Array.isArray(summary.risks_and_headwinds) && summary.risks_and_headwinds.length > 0) {
    for (const risk of summary.risks_and_headwinds) {
      lines.push(`- ${String(risk).trim()}`);
    }
  } else {
    lines.push('_No explicit risks or headwinds highlighted on the call._');
  }

  return `${lines.join('\n').trim()}\n`;
}

function buildSinglePassPrompt(company, transcriptText) {
  const quarterHint = company.quarter || 'null unless explicitly stated in the transcript';
  return [
    'Summarize this Indian equity earnings call transcript strictly from the text.',
    '',
    'FILING METADATA:',
    `- Company Name: ${company.company_name}`,
    `- NSE Symbol: ${company.nse_symbol || ''}`,
    `- BSE Scrip: ${company.bse_scrip || ''}`,
    `- Filing / Call Date: ${company.call_date || ''}`,
    `- Detected Quarter Hint: ${quarterHint}`,
    '',
    'TRANSCRIPT START',
    '----------------',
    transcriptText,
    '----------------',
    'TRANSCRIPT END',
  ].join('\n');
}

function chunkTranscriptText(transcriptText, maxChunkChars = MAP_CHUNK_TARGET_CHARS) {
  const paragraphs = String(transcriptText || '').split(/\n{2,}/);
  const chunks = [];
  let current = [];
  let currentLen = 0;

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) continue;

    if (trimmed.length > maxChunkChars) {
      if (current.length > 0) {
        chunks.push(current.join('\n\n'));
        current = [];
        currentLen = 0;
      }
      for (let i = 0; i < trimmed.length; i += maxChunkChars) {
        chunks.push(trimmed.slice(i, i + maxChunkChars));
      }
      continue;
    }

    const nextLen = currentLen + (current.length > 0 ? 2 : 0) + trimmed.length;
    if (current.length > 0 && nextLen > maxChunkChars) {
      chunks.push(current.join('\n\n'));
      current = [trimmed];
      currentLen = trimmed.length;
    } else {
      current.push(trimmed);
      currentLen = nextLen;
    }
  }

  if (current.length > 0) {
    chunks.push(current.join('\n\n'));
  }

  return chunks;
}

async function generateStructuredJson(aiClient, { preferredModel, prompt, schema }) {
  const candidates = [];
  for (const m of [preferredModel, ...GEMINI_FALLBACK_CASCADE]) {
    if (m && !candidates.includes(m)) {
      candidates.push(m);
    }
  }

  let lastError = null;
  for (const candidateModel of candidates) {
    let interaction;
    try {
      interaction = await aiClient.interactions.create({
        model: candidateModel,
        system_instruction: SYSTEM_PROMPT,
        input: prompt,
        store: false,
        generation_config: { seed: 0 },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema,
        },
      });
    } catch (err) {
      lastError = err;
      continue;
    }

    const rawText = String(interaction?.output_text || '').trim();
    if (!rawText) {
      lastError = new SummarizerError(`Empty output_text from Gemini model ${candidateModel}`);
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (parseErr) {
      lastError = new SummarizerError(
        `Invalid JSON returned by ${candidateModel}: ${parseErr.message}`
      );
      continue;
    }

    const inputTokens = Number(interaction?.usage?.total_input_tokens || 0);
    const outputTokens = Number(interaction?.usage?.total_output_tokens || 0);

    return {
      parsed,
      modelUsed: candidateModel,
      inputTokens,
      outputTokens,
    };
  }

  throw new SummarizerError(
    `All Gemini candidate models failed: ${lastError ? lastError.message : 'unknown error'}`
  );
}

/**
 * Summarize an extracted concall transcript using @google/genai Interactions API,
 * enforce CANONICAL_CONCALL_SCHEMA + deterministic numeric grounding, and render GFM Markdown.
 */
async function summarizeTranscript(
  company,
  transcriptText,
  apiKey = defaultConfig.geminiApiKey,
  modelName = defaultConfig.geminiModel,
  options = {}
) {
  const cleanTranscript = String(transcriptText || '').trim();
  if (!cleanTranscript) {
    throw new SummarizerError('Cannot summarize an empty transcript');
  }

  const resolvedModel = resolveGeminiModel(modelName);
  const aiClient =
    options.aiClient ||
    (() => {
      const cleanedKey = String(apiKey || '').trim();
      if (!cleanedKey) {
        throw new SummarizerError('GEMINI_API_KEY is missing. Set it in .env before summarizing.');
      }
      return new GoogleGenAI({ apiKey: cleanedKey });
    })();

  const singlePassLimit = options.singlePassMaxChars || SINGLE_PASS_MAX_CHARS;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let activeModelUsed = resolvedModel;
  let rawSummaryObj;
  let chunkCount = 1;

  if (cleanTranscript.length <= singlePassLimit) {
    const prompt = buildSinglePassPrompt(company, cleanTranscript);
    const res = await generateStructuredJson(aiClient, {
      preferredModel: resolvedModel,
      prompt,
      schema: CANONICAL_CONCALL_SCHEMA,
    });
    rawSummaryObj = res.parsed;
    activeModelUsed = res.modelUsed;
    totalInputTokens += res.inputTokens;
    totalOutputTokens += res.outputTokens;
  } else {
    const chunks = chunkTranscriptText(
      cleanTranscript,
      options.mapChunkTargetChars || MAP_CHUNK_TARGET_CHARS
    );
    chunkCount = chunks.length;
    const mappedExtractions = [];

    for (let i = 0; i < chunks.length; i += 1) {
      const mapPrompt = [
        `Extract all grounded facts, verbatim metrics, guidance quotes, segment highlights, analyst Q&A exchanges, and risks from chunk ${i + 1} of ${chunks.length} for ${company.company_name}.`,
        'Do NOT infer anything outside this chunk.',
        '',
        `CHUNK ${i + 1}/${chunks.length} START`,
        '----------------',
        chunks[i],
        '----------------',
        `CHUNK ${i + 1}/${chunks.length} END`,
      ].join('\n');

      const mapRes = await generateStructuredJson(aiClient, {
        preferredModel: activeModelUsed,
        prompt: mapPrompt,
        schema: CHUNK_EXTRACTION_SCHEMA,
      });
      mappedExtractions.push(mapRes.parsed);
      activeModelUsed = mapRes.modelUsed;
      totalInputTokens += mapRes.inputTokens;
      totalOutputTokens += mapRes.outputTokens;
    }

    const reducePrompt = [
      `Consolidate and deduplicate the following grounded chunk extractions for ${company.company_name} into one cohesive Finosauras concall summary.`,
      'STRICT RULE: Use ONLY facts, numbers, and verbatim evidence_quote strings present in the extracted chunks below. Never invent or alter figures.',
      '',
      'FILING METADATA:',
      `- Company Name: ${company.company_name}`,
      `- NSE Symbol: ${company.nse_symbol || ''}`,
      `- BSE Scrip: ${company.bse_scrip || ''}`,
      `- Filing / Call Date: ${company.call_date || ''}`,
      `- Quarter Hint: ${company.quarter || 'null unless present in chunks'}`,
      '',
      'EXTRACTED CHUNKS JSON:',
      JSON.stringify(mappedExtractions, null, 2),
    ].join('\n');

    const reduceRes = await generateStructuredJson(aiClient, {
      preferredModel: activeModelUsed,
      prompt: reducePrompt,
      schema: CANONICAL_CONCALL_SCHEMA,
    });
    rawSummaryObj = reduceRes.parsed;
    activeModelUsed = reduceRes.modelUsed;
    totalInputTokens += reduceRes.inputTokens;
    totalOutputTokens += reduceRes.outputTokens;
  }

  const validated = validateConcallSummary(rawSummaryObj, company);
  const originalMetricCount = validated.key_metrics.length;
  validated.key_metrics = filterGroundedMetrics(validated.key_metrics, cleanTranscript);
  validated.guidance = filterGroundedGuidance(validated.guidance, cleanTranscript);
  const droppedMetricsCount = originalMetricCount - validated.key_metrics.length;

  const summaryMarkdown = generateMarkdownSummary(validated);

  return {
    summary: validated,
    summaryJson: JSON.stringify(validated, null, 2),
    summaryMarkdown,
    modelUsed: activeModelUsed,
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    chunkCount,
    droppedMetricsCount,
  };
}

module.exports = {
  CANONICAL_CONCALL_SCHEMA,
  CHUNK_EXTRACTION_SCHEMA,
  SummarizerError,
  resolveGeminiModel,
  normalizeThousandCommas,
  isMetricGrounded,
  filterGroundedMetrics,
  filterGroundedGuidance,
  validateConcallSummary,
  generateMarkdownSummary,
  chunkTranscriptText,
  summarizeTranscript,
};
