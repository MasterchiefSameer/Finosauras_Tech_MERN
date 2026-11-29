import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';

const STATUS_LABELS = {
  DISCOVERED: 'Discovered',
  EXTRACTED: 'Extracted',
  SUMMARIZING: 'Summarizing…',
  COMPLETED: 'Completed',
  FAILED: 'Failed',
};

export function StatusBadge({ status }) {
  const normalized = status || 'DISCOVERED';
  const isAnimated = normalized === 'SUMMARIZING' || normalized === 'EXTRACTED';
  return (
    <span className={`status-badge status-badge--${normalized}`}>
      {isAnimated ? <span className="pulse-dot" aria-hidden="true" /> : null}
      {STATUS_LABELS[normalized] || normalized}
    </span>
  );
}

export function FilingSidebar({
  companies,
  filings,
  selectedFilingId,
  onSelectFiling,
}) {
  const [query, setQuery] = useState('');
  const [activeSymbol, setActiveSymbol] = useState('ALL');

  const activeSymbolsSet = useMemo(() => {
    const s = new Set();
    for (const f of filings) {
      if (f.nse_symbol) s.add(f.nse_symbol);
    }
    return s;
  }, [filings]);

  const filteredFilings = useMemo(() => {
    const q = query.trim().toLowerCase();
    return filings.filter((f) => {
      if (activeSymbol !== 'ALL' && f.nse_symbol !== activeSymbol) {
        return false;
      }
      if (!q) return true;
      return (
        (f.company_name || '').toLowerCase().includes(q) ||
        (f.nse_symbol || '').toLowerCase().includes(q) ||
        (f.bse_scrip || '').toLowerCase().includes(q) ||
        (f.quarter || '').toLowerCase().includes(q)
      );
    });
  }, [filings, activeSymbol, query]);

  const completedCount = useMemo(
    () => filings.filter((f) => f.status === 'COMPLETED').length,
    [filings]
  );

  return (
    <aside className="filing-sidebar" aria-label="Concall filing queue">
      <div className="sidebar-controls">
        <div className="search-box">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            className="search-input"
            placeholder="Filter by company, ticker, or scrip…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Filter filings"
          />
        </div>

        <div className="watchlist-strip" role="tablist" aria-label="Watchlist filter">
          <button
            type="button"
            className={`ticker-chip ${activeSymbol === 'ALL' ? 'ticker-chip--active' : ''}`}
            onClick={() => setActiveSymbol('ALL')}
          >
            All ({filings.length})
          </button>
          {companies.map((c) => {
            const hasFiling = activeSymbolsSet.has(c.nse_symbol);
            const isActive = activeSymbol === c.nse_symbol;
            return (
              <button
                key={c.nse_symbol}
                type="button"
                className={`ticker-chip ${isActive ? 'ticker-chip--active' : ''}`}
                onClick={() =>
                  setActiveSymbol((prev) => (prev === c.nse_symbol ? 'ALL' : c.nse_symbol))
                }
                title={`${c.company_name} (${c.sector})`}
              >
                {c.nse_symbol}
                {hasFiling ? ' •' : ''}
              </button>
            );
          })}
        </div>
      </div>

      <div className="sidebar-meta-row">
        <span>Showing {filteredFilings.length} filings</span>
        <span>{completedCount} summarized</span>
      </div>

      <ul className="filing-list">
        {filteredFilings.map((filing) => {
          const isSelected = filing.id === selectedFilingId;
          const tickerDisplay = [filing.nse_symbol, filing.bse_scrip]
            .filter(Boolean)
            .join(' · ');

          return (
            <li key={filing.id}>
              <button
                type="button"
                className={`filing-row ${isSelected ? 'filing-row--selected' : ''}`}
                onClick={() => onSelectFiling(filing.id)}
              >
                <div className="filing-row-top">
                  <span className="filing-ticker">
                    {tickerDisplay || filing.company_name}
                  </span>
                  <StatusBadge status={filing.status} />
                </div>

                <div className="filing-company">{filing.company_name}</div>

                <div className="filing-row-bottom">
                  <span>{filing.quarter || 'Concall'}</span>
                  <span>
                    {filing.call_date} · {filing.source}
                  </span>
                </div>
              </button>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
