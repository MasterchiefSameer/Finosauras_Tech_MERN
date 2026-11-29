const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const config = require('../config');
const { extractTranscriptFromPdf } = require('../services/extractor.service');
const {
  CANONICAL_CONCALL_SCHEMA,
  SummarizerError,
  resolveGeminiModel,
  filterGroundedMetrics,
  filterGroundedGuidance,
  validateConcallSummary,
  generateMarkdownSummary,
  summarizeTranscript,
} = require('../services/summarizer.service');

test('1. filterGroundedMetrics & filterGroundedGuidance enforce strict numeric grounding without space-merge false positives', () => {
  const transcript = [
    'In 2026 73 analysts joined the call.',
    'Our quarterly revenue was ₹73,188 crore, up 11.2% YoY and 1.3% QoQ.',
    'First half sales stood at INR3,12,836 million.',
    'Management expects R&D spend between 6% to 7% of sales in FY27.',
  ].join(' ');

  const metrics = [
    // Valid Western comma metric
    {
      metric_name: 'Revenue',
      reported_value: '₹73,188 crore',
      period: 'Q2 FY27',
      yoy_change: '11.2%',
      qoq_change: '1.3%',
      evidence_quote: 'Our quarterly revenue was ₹73,188 crore, up 11.2% YoY and 1.3% QoQ.',
    },
    // Valid Indian lakh/crore comma metric + hallucinated QoQ delta (9.9% not in text -> qoq_change nulled)
    {
      metric_name: 'H1 Sales',
      reported_value: 'INR3,12,836 million',
      period: 'H1 FY27',
      yoy_change: null,
      qoq_change: '9.9%',
      evidence_quote: 'First half sales stood at INR3,12,836 million.',
    },
    // Space-collapse trap: "2026" followed by "73" must NOT match hallucinated "267"
    {
      metric_name: 'Hallucinated Cross-Word Trap',
      reported_value: '₹267 crore',
      period: 'Q2 FY27',
      yoy_change: null,
      qoq_change: null,
      evidence_quote: 'In 2026 73 analysts joined the call.',
    },
    // Missing evidence_quote -> rejected
    {
      metric_name: 'No Evidence Metric',
      reported_value: '11.2%',
      period: 'Q2 FY27',
      yoy_change: null,
      qoq_change: null,
      evidence_quote: '',
    },
  ];

  const grounded = filterGroundedMetrics(metrics, transcript);
  assert.equal(grounded.length, 2);
  assert.equal(grounded[0].metric_name, 'Revenue');
  assert.equal(grounded[0].yoy_change, '11.2%');
  assert.equal(grounded[1].metric_name, 'H1 Sales');
  assert.equal(grounded[1].qoq_change, null, 'Ungrounded QoQ delta should be cleared to null');

  const guidance = [
    {
      topic: 'R&D Spend',
      statement: 'R&D expected at 6% to 7% of sales.',
      target_range_or_value: '6% to 7%',
      timeframe: 'FY27',
      evidence_quote: 'Management expects R&D spend between 6% to 7% of sales in FY27.',
    },
    {
      topic: 'Hallucinated Margin Target',
      statement: 'Margins will hit 28.5%.',
      target_range_or_value: '28.5%',
      timeframe: 'FY27',
      evidence_quote: 'Margins outlook discussed.',
    },
  ];

  const groundedGuidance = filterGroundedGuidance(guidance, transcript);
  assert.equal(groundedGuidance.length, 1);
  assert.equal(groundedGuidance[0].topic, 'R&D Spend');
});

test('2. Bundled sample outputs (TCS, HDFCBANK, SUNPHARMA) validate & ground cleanly against Stage 2 PDF transcripts', async () => {
  const sampleOutputsDir = path.resolve(config.dataDir, 'sample_outputs');
  const pairs = [
    { json: 'tcs_q2_fy27.json', pdf: 'tcs_q2_fy27.pdf' },
    { json: 'hdfcbank_q2_fy27.json', pdf: 'hdfcbank_q2_fy27.pdf' },
    { json: 'sunpharma_q2_fy27.json', pdf: 'sunpharma_q2_fy27.pdf' },
  ];

  for (const pair of pairs) {
    const rawSummary = JSON.parse(
      fs.readFileSync(path.join(sampleOutputsDir, pair.json), 'utf8')
    );
    const extracted = await extractTranscriptFromPdf(path.join(config.samplesDir, pair.pdf));

    const validated = validateConcallSummary(rawSummary);
    const groundedMetrics = filterGroundedMetrics(validated.key_metrics, extracted.cleanedText);
    const groundedGuidance = filterGroundedGuidance(validated.guidance, extracted.cleanedText);

    assert.equal(
      groundedMetrics.length,
      validated.key_metrics.length,
      `${pair.json}: every bundled metric should be grounded in ${pair.pdf}`
    );
    assert.equal(
      groundedGuidance.length,
      validated.guidance.length,
      `${pair.json}: every bundled guidance item should be grounded in ${pair.pdf}`
    );
  }
});

test('3. generateMarkdownSummary produces pipe-escaped GFM tables and clean non-guidance notices', () => {
  const validated = validateConcallSummary({
    company_name: 'Tata Consultancy Services Ltd',
    nse_symbol: 'TCS',
    bse_scrip: '532540',
    quarter: 'Q2 FY27',
    call_date: '2026-10-14',
    overall_sentiment: 'positive',
    tldr: 'Resilient Q2 with ₹73,188 crore revenue.',
    management_commentary: ['Broad-based international sequential growth.'],
    key_metrics: [
      {
        metric_name: 'Revenue | Consolidated',
        reported_value: '₹73,188 crore',
        period: 'Q2 FY27',
        yoy_change: '11.2%',
        qoq_change: null,
        evidence_quote: 'Our quarterly revenue was ₹73,188 crore.',
      },
    ],
    guidance: [],
    segment_performance: [
      {
        segment_name: 'BFSI',
        performance_summary: 'Strongest vertical.',
        reported_metric: '3.9% YoY CC',
      },
    ],
    notable_qa: [
      {
        analyst_name_or_firm: 'Ravi Menon - Axis Capital',
        question_topic: 'India business',
        question_summary: 'Asked about project deferral.',
        management_answer: 'Expected to recover in H2.',
      },
    ],
    risks_and_headwinds: ['Furlough seasonality in Q3.'],
  });

  const md = generateMarkdownSummary(validated);
  assert.ok(md.includes('# Tata Consultancy Services Ltd (TCS / 532540) — Q2 FY27'));
  assert.ok(md.includes('| Revenue \\| Consolidated | **₹73,188 crore** | 11.2% | — | Q2 FY27 |'));
  assert.ok(md.includes('_No formal quantitative guidance stated on the call._'));
  assert.ok(md.includes('### 1. India business — _Ravi Menon - Axis Capital_'));
});

test('4. summarizeTranscript upgrades deprecated models, cascades on 503, strips hallucinated metrics, and supports Map-Reduce', async () => {
  // Verify schema contains zero OpenAPI-only "nullable" keys and zero "$defs"
  const schemaStr = JSON.stringify(CANONICAL_CONCALL_SCHEMA);
  assert.equal(schemaStr.includes('"nullable"'), false);
  assert.equal(schemaStr.includes('"$defs"'), false);

  // Deprecated model names upgrade to gemini-4-hydrogen
  assert.equal(resolveGeminiModel('gemini-2.5-flash'), 'gemini-4-hydrogen');
  assert.equal(resolveGeminiModel('gemini-1.5-pro'), 'gemini-4-hydrogen');

  // Missing API key without injected client throws SummarizerError
  await assert.rejects(
    () =>
      summarizeTranscript(
        { company_name: 'TCS', nse_symbol: 'TCS', bse_scrip: '532540', call_date: '2026-10-14' },
        'Moderator: Revenue was ₹73,188 crore.',
        ''
      ),
    SummarizerError
  );

  // Single-pass with 503 failover (gemini-4-hydrogen -> gemini-3.5-flash-lite) + hallucinated metric drop
  const calls = [];
  const mockSinglePassClient = {
    interactions: {
      async create(req) {
        calls.push(req);
        if (req.model === 'gemini-4-hydrogen') {
          throw new Error('503 Service Unavailable');
        }
        return {
          output_text: JSON.stringify({
            company_name: 'Tata Consultancy Services Ltd',
            nse_symbol: 'TCS',
            bse_scrip: '532540',
            quarter: 'Q2 FY27',
            call_date: '2026-10-14',
            overall_sentiment: 'positive',
            tldr: 'Revenue stood at ₹73,188 crore with 24% operating margin.',
            management_commentary: ['Operating margin held steady at 24%.'],
            key_metrics: [
              {
                metric_name: 'Revenue',
                reported_value: '₹73,188 crore',
                period: 'Q2 FY27',
                yoy_change: '11.2%',
                qoq_change: null,
                evidence_quote: 'Revenue was ₹73,188 crore, up 11.2% YoY.',
              },
              {
                metric_name: 'Hallucinated EPS',
                reported_value: '₹999.45',
                period: 'Q2 FY27',
                yoy_change: null,
                qoq_change: null,
                evidence_quote: 'EPS was strong.',
              },
            ],
            guidance: [],
            segment_performance: [],
            notable_qa: [],
            risks_and_headwinds: [],
          }),
          usage: { total_input_tokens: 4200, total_output_tokens: 610 },
        };
      },
    },
  };

  const singleResult = await summarizeTranscript(
    {
      company_name: 'Tata Consultancy Services Ltd',
      nse_symbol: 'TCS',
      bse_scrip: '532540',
      quarter: 'Q2 FY27',
      call_date: '2026-10-14',
    },
    'Management: Revenue was ₹73,188 crore, up 11.2% YoY. Operating margin held steady at 24%.',
    'unused-with-mock',
    'gemini-2.5-flash',
    { aiClient: mockSinglePassClient }
  );

  assert.equal(calls[0].model, 'gemini-4-hydrogen');
  assert.equal(calls[0].store, false);
  assert.equal(calls[0].response_format.mime_type, 'application/json');
  assert.equal(singleResult.modelUsed, 'gemini-3.5-flash-lite');
  assert.equal(singleResult.summary.key_metrics.length, 1);
  assert.equal(singleResult.droppedMetricsCount, 1);
  assert.equal(singleResult.inputTokens, 4200);
  assert.equal(singleResult.outputTokens, 610);

  // Map-Reduce path when transcript exceeds singlePassMaxChars
  let mrCalls = 0;
  const mockMapReduceClient = {
    interactions: {
      async create(req) {
        mrCalls += 1;
        if (req.input.includes('CHUNK ')) {
          return {
            output_text: JSON.stringify({
              key_points: ['Margin at 24%.'],
              key_metrics: [
                {
                  metric_name: 'Operating Margin',
                  reported_value: '24%',
                  period: 'Q2 FY27',
                  yoy_change: null,
                  qoq_change: null,
                  evidence_quote: 'Operating margin was 24%.',
                },
              ],
              guidance: [],
              segment_performance: [],
              notable_qa: [],
              risks_and_headwinds: [],
            }),
            usage: { total_input_tokens: 1000, total_output_tokens: 200 },
          };
        }
        return {
          output_text: JSON.stringify({
            company_name: 'Infosys Ltd',
            nse_symbol: 'INFY',
            bse_scrip: '500209',
            quarter: 'Q2 FY27',
            call_date: '2026-10-17',
            overall_sentiment: 'positive',
            tldr: 'Operating margin was 24%.',
            management_commentary: ['Margin at 24%.'],
            key_metrics: [
              {
                metric_name: 'Operating Margin',
                reported_value: '24%',
                period: 'Q2 FY27',
                yoy_change: null,
                qoq_change: null,
                evidence_quote: 'Operating margin was 24%.',
              },
            ],
            guidance: [],
            segment_performance: [],
            notable_qa: [],
            risks_and_headwinds: [],
          }),
          usage: { total_input_tokens: 800, total_output_tokens: 300 },
        };
      },
    },
  };

  const longTranscript = `${'Management: Operating margin was 24%.\n\n'.repeat(30)}`;
  const mrResult = await summarizeTranscript(
    { company_name: 'Infosys Ltd', nse_symbol: 'INFY', bse_scrip: '500209', call_date: '2026-10-17' },
    longTranscript,
    'unused',
    'gemini-4-hydrogen',
    { aiClient: mockMapReduceClient, singlePassMaxChars: 400, mapChunkTargetChars: 500 }
  );

  assert.ok(mrResult.chunkCount >= 2);
  assert.equal(mrCalls, mrResult.chunkCount + 1);
  assert.equal(mrResult.summary.key_metrics[0].reported_value, '24%');
});
