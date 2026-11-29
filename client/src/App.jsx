import { useMemo } from 'react';
import { FilingSidebar } from './components/FilingSidebar.jsx';
import { SummaryReader } from './components/SummaryReader.jsx';
import { TopBar } from './components/TopBar.jsx';
import { useConcallFeed } from './hooks/useConcallFeed.js';

function App() {
  const {
    connectionState,
    health,
    companies,
    filings,
    summariesById,
    selectedFilingId,
    setSelectedFilingId,
    initialLoading,
    bootError,
    isReplaying,
    triggerDemoReplay,
    reload,
  } = useConcallFeed();

  const selectedFiling = useMemo(
    () => filings.find((f) => f.id === selectedFilingId) || null,
    [filings, selectedFilingId]
  );

  const selectedSummaryRecord = selectedFilingId
    ? summariesById[selectedFilingId] || null
    : null;

  return (
    <div className="desk-shell">
      <TopBar
        connectionState={connectionState}
        health={health}
        watchlistCount={companies.length}
        isReplaying={isReplaying}
        onReplayDemo={triggerDemoReplay}
      />

      <div className="desk-workspace">
        <FilingSidebar
          companies={companies}
          filings={filings}
          selectedFilingId={selectedFilingId}
          onSelectFiling={setSelectedFilingId}
        />

        <SummaryReader
          key={selectedFilingId || 'empty'}
          filing={selectedFiling}
          summaryRecord={selectedSummaryRecord}
          initialLoading={initialLoading}
          bootError={bootError}
          isReplaying={isReplaying}
          onReplayDemo={triggerDemoReplay}
          onRetryBoot={reload}
        />
      </div>
    </div>
  );
}

export default App;
