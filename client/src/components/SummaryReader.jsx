import { Fragment, useMemo, useState } from 'react';
import { Check, Copy, Play, Quote } from 'lucide-react';
import { StatusBadge } from './FilingSidebar.jsx';

const PIPELINE_STEPS = [
  { key: 'DISCOVERED', label: '1. Exchange PDF discovered & verified (%PDF-)' },
  { key: 'EXTRACTED', label: '2. Coordinate-sorted text & speaker turns extracted' },
  { key: 'SUMMARIZING', label: '3. Grounded Gemini JSON & numeric verification running' },
  { key: 'COMPLETED', label: '4. Grounded brief & Markdown published' },
];

function splitEscapedPipeRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let buf = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      buf += '|';
      i += 1;
    } else if (trimmed[i] === '|') {
      cells.push(buf.trim());
      buf = '';
    } else {
      buf += trimmed[i];
    }
  }
  cells.push(buf.trim());
  return cells;
}

function renderInlineFormatting(text) {
  if (!text) return null;
  const parts = String(text).split(/(\*\*[^*]+\*\*|`[^`]+`|_[^_]+_)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith('`') && part.endsWith('`')) {
      return <code key={idx}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith('_') && part.endsWith('_') && part.length > 2) {
      return <em key={idx}>{part.slice(1, -1)}</em>;
    }
    return <Fragment key={idx}>{part}</Fragment>;
  });
}

function MarkdownDocument({ markdown }) {
  const blocks = useMemo(() => {
    const lines = String(markdown || '').split(/\r?\n/);
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        i += 1;
        continue;
      }

      if (trimmed.startsWith('# ')) {
        out.push({ type: 'h1', text: trimmed.slice(2) });
        i += 1;
        continue;
      }
      if (trimmed.startsWith('## ')) {
        out.push({ type: 'h2', text: trimmed.slice(3) });
        i += 1;
        continue;
      }
      if (trimmed.startsWith('### ')) {
        out.push({ type: 'h3', text: trimmed.slice(4) });
        i += 1;
        continue;
      }

      if (trimmed.startsWith('|') && i + 1 < lines.length && /^\|\s*:?-/.test(lines[i + 1].trim())) {
        const headers = splitEscapedPipeRow(trimmed);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim().startsWith('|')) {
          rows.push(splitEscapedPipeRow(lines[i].trim()));
          i += 1;
        }
        out.push({ type: 'table', headers, rows });
        continue;
      }

      if (trimmed.startsWith('>')) {
        out.push({ type: 'quote', text: trimmed.replace(/^>\s*/, '') });
        i += 1;
        continue;
      }

      if (trimmed.startsWith('- ')) {
        const items = [];
        while (i < lines.length && lines[i].trim().startsWith('- ')) {
          const itemText = lines[i].trim().slice(2);
          let subQuote = null;
          if (i + 1 < lines.length && lines[i + 1].trim().startsWith('>')) {
            subQuote = lines[i + 1].trim().replace(/^>\s*/, '');
            i += 1;
          }
          items.push({ text: itemText, subQuote });
          i += 1;
        }
        out.push({ type: 'ul', items });
        continue;
      }

      out.push({ type: 'p', text: trimmed });
      i += 1;
    }

    return out;
  }, [markdown]);

  return (
    <article className="markdown-sheet">
      {blocks.map((block, idx) => {
        if (block.type === 'h1') return <h1 key={idx}>{renderInlineFormatting(block.text)}</h1>;
        if (block.type === 'h2') return <h2 key={idx}>{renderInlineFormatting(block.text)}</h2>;
        if (block.type === 'h3') return <h3 key={idx}>{renderInlineFormatting(block.text)}</h3>;
        if (block.type === 'quote') {
          return <blockquote key={idx}>{renderInlineFormatting(block.text)}</blockquote>;
        }
        if (block.type === 'ul') {
          return (
            <ul key={idx} className="clean-list">
              {block.items.map((item, j) => (
                <li key={j}>
                  {renderInlineFormatting(item.text)}
                  {item.subQuote ? (
                    <blockquote>{renderInlineFormatting(item.subQuote)}</blockquote>
                  ) : null}
                </li>
              ))}
            </ul>
          );
        }
        if (block.type === 'table') {
          return (
            <div key={idx} className="metrics-table-wrap">
              <table className="metrics-table">
                <thead>
                  <tr>
                    {block.headers.map((h, hIdx) => (
                      <th key={hIdx}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rIdx) => (
                    <tr key={rIdx}>
                      {row.map((cell, cIdx) => (
                        <td key={cIdx}>{renderInlineFormatting(cell)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return <p key={idx}>{renderInlineFormatting(block.text)}</p>;
      })}
    </article>
  );
}

function RawJsonInspector({ summary }) {
  const formattedLines = useMemo(
    () => JSON.stringify(summary, null, 2).split('\n'),
    [summary]
  );

  return (
    <pre className="json-viewer">
      <code>
        {formattedLines.map((line, idx) => {
          const isEvidence = line.includes('"evidence_quote"');
          return (
            <span
              key={idx}
              className={isEvidence ? 'json-line--evidence' : undefined}
            >
              {line}
              {'\n'}
            </span>
          );
        })}
      </code>
    </pre>
  );
}

export function SummaryReader({
  filing,
  summaryRecord,
  initialLoading,
  bootError,
  isReplaying,
  onReplayDemo,
  onRetryBoot,
}) {
  const [activeTab, setActiveTab] = useState('brief');
  const [showAllQuotes, setShowAllQuotes] = useState(false);
  const [expandedMetricRows, setExpandedMetricRows] = useState({});
  const [copiedTarget, setCopiedTarget] = useState(null);

  if (initialLoading) {
    return (
      <main className="reader-pane">
        <div className="reader-scroll">
          <div className="state-panel">
            <h2>Connecting to concall pipeline…</h2>
            <p>Loading monitored NSE &amp; BSE filings and attaching to /ws/feed.</p>
          </div>
        </div>
      </main>
    );
  }

  if (bootError) {
    return (
      <main className="reader-pane">
        <div className="reader-scroll">
          <div className="state-panel">
            <h2>Backend server unreachable</h2>
            <p>{bootError} Confirm the Express server is running on port 8000, then retry.</p>
            <button type="button" className="btn-primary" onClick={onRetryBoot}>
              Retry connection
            </button>
          </div>
        </div>
      </main>
    );
  }

  if (!filing) {
    return (
      <main className="reader-pane">
        <div className="reader-scroll">
          <div className="state-panel">
            <h2>No concall transcripts in queue yet</h2>
            <p>
              The watcher monitors 10 listed Indian companies across NSE and BSE. Run the
              offline demo stream to watch real concall PDFs extract, ground, and summarize live.
            </p>
            <button
              type="button"
              className="btn-primary"
              onClick={onReplayDemo}
              disabled={isReplaying}
            >
              <Play size={14} aria-hidden="true" />
              {isReplaying ? 'Streaming replay…' : 'Replay demo stream'}
            </button>
          </div>
        </div>
      </main>
    );
  }

  if (filing.status === 'FAILED') {
    return (
      <main className="reader-pane">
        <div className="reader-scroll">
          <div className="state-panel">
            <div className="filing-row-top" style={{ marginBottom: '10px' }}>
              <h2>{filing.company_name}</h2>
              <StatusBadge status="FAILED" />
            </div>
            <p>
              Processing halted safely without impacting other queued filings:{' '}
              <strong>{filing.error_message || 'Unreadable PDF or missing LLM key.'}</strong>
            </p>
            <button type="button" className="btn-secondary" onClick={onReplayDemo}>
              Replay demo stream
            </button>
          </div>
        </div>
      </main>
    );
  }

  const summary = summaryRecord?.summary || null;
  const summaryMarkdown = summaryRecord?.summary_markdown || '';

  if (filing.status !== 'COMPLETED' || !summary) {
    const activeStageIdx = PIPELINE_STEPS.findIndex((s) => s.key === filing.status);
    return (
      <main className="reader-pane">
        <div className="reader-scroll">
          <div className="state-panel">
            <div className="filing-row-top" style={{ marginBottom: '8px' }}>
              <h2>{filing.company_name}</h2>
              <StatusBadge status={filing.status} />
            </div>
            <p>
              {filing.status === 'COMPLETED'
                ? 'Loading verified summary record…'
                : 'Streaming live pipeline stages over WebSocket (/ws/feed)…'}
            </p>
            <div className="pipeline-stepper">
              {PIPELINE_STEPS.map((step, idx) => {
                const stateClass =
                  idx < activeStageIdx
                    ? 'step-item--done'
                    : idx === activeStageIdx
                      ? 'step-item--active'
                      : '';
                return (
                  <div key={step.key} className={`step-item ${stateClass}`}>
                    <span>{idx < activeStageIdx ? '✓' : idx === activeStageIdx ? '●' : '○'}</span>
                    <span>{step.label}</span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </main>
    );
  }

  const toggleMetricQuote = (idx) => {
    setExpandedMetricRows((prev) => ({
      ...prev,
      [idx]: !prev[idx],
    }));
  };

  const handleCopy = async (kind) => {
    const text =
      kind === 'json' ? JSON.stringify(summary, null, 2) : summaryMarkdown;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedTarget(kind);
      window.setTimeout(() => setCopiedTarget(null), 1800);
    } catch {
      // Clipboard API unavailable in restricted contexts
    }
  };

  const tickers = [summary.nse_symbol || filing.nse_symbol, summary.bse_scrip || filing.bse_scrip]
    .filter(Boolean)
    .join(' / ');
  const sentiment = (summary.overall_sentiment || 'neutral').toLowerCase();

  return (
    <main className="reader-pane">
      <div className="reader-header">
        <div className="reader-title-row">
          <div>
            <h1 className="reader-heading">
              {summary.company_name}{' '}
              {summary.quarter ? `— ${summary.quarter}` : ''}
            </h1>
            <div className="reader-submeta">
              <span>{tickers}</span>
              <span>Call date: {summary.call_date}</span>
              <span className={`tone-badge tone-badge--${sentiment}`}>
                Tone: {sentiment}
              </span>
              {summaryRecord?.model_used ? (
                <span>Model: {summaryRecord.model_used}</span>
              ) : null}
              {summaryRecord?.input_tokens ? (
                <span>
                  Tokens: {summaryRecord.input_tokens.toLocaleString()} in /{' '}
                  {(summaryRecord.output_tokens || 0).toLocaleString()} out
                </span>
              ) : null}
            </div>
          </div>

          <div className="reader-actions">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => handleCopy('markdown')}
            >
              {copiedTarget === 'markdown' ? <Check size={13} /> : <Copy size={13} />}
              {copiedTarget === 'markdown' ? 'Copied Markdown' : 'Copy Markdown'}
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => handleCopy('json')}
            >
              {copiedTarget === 'json' ? <Check size={13} /> : <Copy size={13} />}
              {copiedTarget === 'json' ? 'Copied JSON' : 'Copy JSON'}
            </button>
          </div>
        </div>

        <nav className="reader-tabs" aria-label="Summary view mode">
          <button
            type="button"
            className={`tab-btn ${activeTab === 'brief' ? 'tab-btn--active' : ''}`}
            onClick={() => setActiveTab('brief')}
          >
            Structured brief
          </button>
          <button
            type="button"
            className={`tab-btn ${activeTab === 'markdown' ? 'tab-btn--active' : ''}`}
            onClick={() => setActiveTab('markdown')}
          >
            Markdown
          </button>
          <button
            type="button"
            className={`tab-btn ${activeTab === 'json' ? 'tab-btn--active' : ''}`}
            onClick={() => setActiveTab('json')}
          >
            Raw JSON
          </button>
        </nav>
      </div>

      <div className="reader-scroll">
        {activeTab === 'brief' ? (
          <div className="dossier-container">
            <section className="dossier-section">
              <div className="section-header-row">
                <h2 className="section-title">Executive summary</h2>
              </div>
              <p className="tldr-lead">{summary.tldr}</p>
            </section>

            <section className="dossier-section">
              <div className="section-header-row">
                <h2 className="section-title">
                  Reported financial &amp; operational metrics ({summary.key_metrics?.length || 0})
                </h2>
                {summary.key_metrics?.length > 0 ? (
                  <button
                    type="button"
                    className={`btn-secondary ${showAllQuotes ? 'btn-secondary--active' : ''}`}
                    onClick={() => setShowAllQuotes((prev) => !prev)}
                  >
                    <Quote size={12} aria-hidden="true" />
                    {showAllQuotes ? 'Hide verbatim quotes' : 'Show all verbatim quotes'}
                  </button>
                ) : null}
              </div>

              {summary.key_metrics?.length > 0 ? (
                <div className="metrics-table-wrap">
                  <table className="metrics-table">
                    <thead>
                      <tr>
                        <th>Metric</th>
                        <th>Reported value</th>
                        <th>YoY</th>
                        <th>QoQ</th>
                        <th>Period</th>
                        <th>Transcript proof</th>
                      </tr>
                    </thead>
                    <tbody>
                      {summary.key_metrics.map((m, idx) => {
                        const isOpen = showAllQuotes || Boolean(expandedMetricRows[idx]);
                        return (
                          <Fragment key={`${m.metric_name}-${idx}`}>
                            <tr>
                              <td>{m.metric_name}</td>
                              <td className="metric-value-cell">{m.reported_value}</td>
                              <td className="metric-delta-cell">{m.yoy_change || '—'}</td>
                              <td className="metric-delta-cell">{m.qoq_change || '—'}</td>
                              <td className="metric-period-cell">{m.period || '—'}</td>
                              <td>
                                <button
                                  type="button"
                                  className={`quote-toggle-btn ${isOpen ? 'quote-toggle-btn--open' : ''}`}
                                  onClick={() => toggleMetricQuote(idx)}
                                  aria-expanded={isOpen}
                                >
                                  <Quote size={11} aria-hidden="true" />
                                  {isOpen ? 'Hide quote' : 'Evidence'}
                                </button>
                              </td>
                            </tr>
                            {isOpen && m.evidence_quote ? (
                              <tr className="evidence-row">
                                <td colSpan={6}>
                                  <blockquote className="evidence-callout">
                                    <span className="evidence-tag">Verbatim transcript quote</span>
                                    “{m.evidence_quote}”
                                  </blockquote>
                                </td>
                              </tr>
                            ) : null}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="muted-notice">
                  No quantitative metrics were explicitly stated in this transcript.
                </p>
              )}
            </section>

            <section className="dossier-section">
              <div className="section-header-row">
                <h2 className="section-title">Management guidance &amp; outlook</h2>
              </div>
              {summary.guidance?.length > 0 ? (
                <div className="guidance-list">
                  {summary.guidance.map((g, idx) => (
                    <div key={idx} className="structured-item">
                      <div className="structured-item-head">
                        <span className="structured-item-title">
                          {g.topic}
                          {g.timeframe ? ` (${g.timeframe})` : ''}
                        </span>
                        {g.target_range_or_value ? (
                          <span className="mono-pill">{g.target_range_or_value}</span>
                        ) : null}
                      </div>
                      <p className="prose-measure" style={{ marginBottom: '10px' }}>
                        {g.statement}
                      </p>
                      {g.evidence_quote ? (
                        <blockquote className="evidence-callout">
                          <span className="evidence-tag">Verbatim guidance quote</span>
                          “{g.evidence_quote}”
                        </blockquote>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="muted-notice">
                  No formal quantitative forward guidance was issued on this call.
                </p>
              )}
            </section>

            <section className="dossier-section">
              <div className="section-header-row">
                <h2 className="section-title">Management commentary</h2>
              </div>
              {summary.management_commentary?.length > 0 ? (
                <ul className="clean-list">
                  {summary.management_commentary.map((point, idx) => (
                    <li key={idx}>{point}</li>
                  ))}
                </ul>
              ) : (
                <p className="muted-notice">No prepared management remarks recorded.</p>
              )}
            </section>

            <section className="dossier-section">
              <div className="section-header-row">
                <h2 className="section-title">Segment &amp; vertical performance</h2>
              </div>
              {summary.segment_performance?.length > 0 ? (
                <div className="segment-grid">
                  {summary.segment_performance.map((seg, idx) => (
                    <div key={idx} className="structured-item">
                      <div className="structured-item-head">
                        <span className="structured-item-title">{seg.segment_name}</span>
                        {seg.reported_metric ? (
                          <span className="mono-pill">{seg.reported_metric}</span>
                        ) : null}
                      </div>
                      <p className="prose-measure">{seg.performance_summary}</p>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="muted-notice">No standalone segment breakdown discussed.</p>
              )}
            </section>

            <section className="dossier-section">
              <div className="section-header-row">
                <h2 className="section-title">Notable analyst Q&amp;A</h2>
              </div>
              {summary.notable_qa?.length > 0 ? (
                <div className="qa-list">
                  {summary.notable_qa.map((qa, idx) => (
                    <div key={idx} className="structured-item">
                      <div className="structured-item-head">
                        <span className="structured-item-title">{qa.question_topic}</span>
                        <span className="qa-meta">{qa.analyst_name_or_firm}</span>
                      </div>
                      <p className="qa-row">
                        <span className="qa-label">Question:</span>
                        {qa.question_summary}
                      </p>
                      <p className="qa-row">
                        <span className="qa-label">Management:</span>
                        {qa.management_answer}
                      </p>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="muted-notice">No Q&amp;A exchanges captured.</p>
              )}
            </section>

            <section className="dossier-section">
              <div className="section-header-row">
                <h2 className="section-title">Risks &amp; headwinds flagged</h2>
              </div>
              {summary.risks_and_headwinds?.length > 0 ? (
                <ul className="clean-list">
                  {summary.risks_and_headwinds.map((risk, idx) => (
                    <li key={idx}>{risk}</li>
                  ))}
                </ul>
              ) : (
                <p className="muted-notice">No explicit headwinds highlighted on this call.</p>
              )}
            </section>
          </div>
        ) : null}

        {activeTab === 'markdown' ? (
          <MarkdownDocument markdown={summaryMarkdown} />
        ) : null}

        {activeTab === 'json' ? <RawJsonInspector summary={summary} /> : null}
      </div>
    </main>
  );
}
