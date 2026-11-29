import { Play, RefreshCw } from 'lucide-react';

export function TopBar({
  connectionState,
  health,
  watchlistCount,
  isReplaying,
  onReplayDemo,
}) {
  const wsLabel =
    connectionState === 'connected'
      ? 'Live · Connected'
      : connectionState === 'reconnecting'
        ? 'Reconnecting…'
        : 'Feed offline';

  return (
    <header className="desk-topbar">
      <div className="topbar-brand">
        <span className="brand-mark">
          <span className="brand-pip" aria-hidden="true" />
          Finosauras
        </span>
        <span className="brand-subtitle">
          NSE &amp; BSE Earnings Concall Intelligence
        </span>
      </div>

      <div className="topbar-telemetry">
        <span className="telemetry-chip" title="Monitored listed Indian companies">
          Watchlist: {watchlistCount || 10} equities
        </span>

        {health?.model ? (
          <span className="telemetry-chip" title="Active structured summarization model">
            Model: {health.model}
          </span>
        ) : null}

        <span
          className={`ws-pill ws-pill--${connectionState}`}
          role="status"
          aria-live="polite"
        >
          <span className="ws-dot" aria-hidden="true" />
          {wsLabel}
        </span>

        <button
          type="button"
          className="btn-primary"
          onClick={onReplayDemo}
          disabled={isReplaying}
        >
          {isReplaying ? (
            <>
              <RefreshCw size={13} aria-hidden="true" />
              Streaming replay…
            </>
          ) : (
            <>
              <Play size={13} aria-hidden="true" />
              Replay demo stream
            </>
          )}
        </button>
      </div>
    </header>
  );
}
