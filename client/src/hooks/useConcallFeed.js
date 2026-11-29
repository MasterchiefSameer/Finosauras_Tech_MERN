import { useCallback, useEffect, useRef, useState } from 'react';

async function fetchBootstrapBundle() {
  const [healthRes, compRes, filingsRes] = await Promise.all([
    fetch('/api/health'),
    fetch('/api/companies'),
    fetch('/api/filings?limit=100'),
  ]);

  if (!healthRes.ok || !compRes.ok || !filingsRes.ok) {
    throw new Error('Backend API returned a non-200 status during startup.');
  }

  const [healthJson, compJson, filingsJson] = await Promise.all([
    healthRes.json(),
    compRes.json(),
    filingsRes.json(),
  ]);

  return { healthJson, compJson, filingsJson };
}

function buildWsUrl() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws/feed`;
}

function upsertFilingList(prevFilings, incomingFiling) {
  if (!incomingFiling || !incomingFiling.id) return prevFilings;
  const idx = prevFilings.findIndex((f) => f.id === incomingFiling.id);
  if (idx === -1) {
    return [incomingFiling, ...prevFilings];
  }
  const next = [...prevFilings];
  next[idx] = { ...next[idx], ...incomingFiling };
  return next;
}

export function useConcallFeed() {
  const [connectionState, setConnectionState] = useState('reconnecting');
  const [health, setHealth] = useState(null);
  const [companies, setCompanies] = useState([]);
  const [filings, setFilings] = useState([]);
  const [summariesById, setSummariesById] = useState({});
  const [selectedFilingId, setSelectedFilingId] = useState(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [bootError, setBootError] = useState(null);
  const [isReplaying, setIsReplaying] = useState(false);
  const [lastHeartbeat, setLastHeartbeat] = useState(null);

  const fetchedSummaryIdsRef = useRef(new Set());

  const applyBootstrap = useCallback(({ healthJson, compJson, filingsJson }) => {
    setBootError(null);
    setHealth(healthJson);
    setIsReplaying(Boolean(healthJson.replaying));
    setCompanies(Array.isArray(compJson.companies) ? compJson.companies : []);

    const loadedFilings = Array.isArray(filingsJson.filings) ? filingsJson.filings : [];
    setFilings(loadedFilings);
    setSelectedFilingId((prev) => {
      if (prev && loadedFilings.some((f) => f.id === prev)) return prev;
      const firstCompleted = loadedFilings.find((f) => f.status === 'COMPLETED');
      return firstCompleted ? firstCompleted.id : loadedFilings[0]?.id || null;
    });
  }, []);

  const loadInitialData = useCallback(async () => {
    setBootError(null);
    try {
      const bundle = await fetchBootstrapBundle();
      applyBootstrap(bundle);
    } catch (err) {
      setBootError(err.message || 'Unable to reach the Finosauras API server.');
    } finally {
      setInitialLoading(false);
    }
  }, [applyBootstrap]);

  useEffect(() => {
    let cancelled = false;
    fetchBootstrapBundle()
      .then((bundle) => {
        if (!cancelled) applyBootstrap(bundle);
      })
      .catch((err) => {
        if (!cancelled) {
          setBootError(err.message || 'Unable to reach the Finosauras API server.');
        }
      })
      .finally(() => {
        if (!cancelled) setInitialLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applyBootstrap]);

  // Fetch summary on demand when selecting a COMPLETED filing not yet in cache
  useEffect(() => {
    if (!selectedFilingId) return;
    const selectedFiling = filings.find((f) => f.id === selectedFilingId);
    if (!selectedFiling || selectedFiling.status !== 'COMPLETED') return;
    if (fetchedSummaryIdsRef.current.has(selectedFilingId)) return;

    let cancelled = false;
    fetchedSummaryIdsRef.current.add(selectedFilingId);

    fetch(`/api/summaries/${encodeURIComponent(selectedFilingId)}`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((payload) => {
        if (cancelled) return;
        setSummariesById((prev) => ({
          ...prev,
          [selectedFilingId]: payload,
        }));
      })
      .catch(() => {
        fetchedSummaryIdsRef.current.delete(selectedFilingId);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedFilingId, filings]);

  // Real-time WebSocket connection with exponential auto-reconnect and PING keepalive
  useEffect(() => {
    let disposed = false;
    let ws = null;
    let reconnectTimer = null;
    let pingInterval = null;
    let attempt = 0;

    function connect() {
      if (disposed) return;
      setConnectionState(attempt === 0 ? 'reconnecting' : 'reconnecting');

      try {
        ws = new WebSocket(buildWsUrl());
      } catch {
        scheduleReconnect();
        return;
      }

      ws.onopen = () => {
        if (disposed) return;
        attempt = 0;
        setConnectionState('connected');
        pingInterval = window.setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send('PING');
          }
        }, 20000);
      };

      ws.onmessage = (evt) => {
        if (disposed) return;
        let msg;
        try {
          msg = JSON.parse(evt.data);
        } catch {
          return;
        }

        const { event, timestamp, data } = msg;

        if (event === 'CONNECTED' || event === 'HEARTBEAT') {
          setLastHeartbeat(timestamp || new Date().toISOString());
          if (data && typeof data.subscribers === 'number') {
            setHealth((prev) => (prev ? { ...prev, subscribers: data.subscribers } : prev));
          }
          return;
        }

        if (event === 'DEMO_RESET') {
          setIsReplaying(true);
          fetchedSummaryIdsRef.current.clear();
          setSummariesById({});
          setFilings((prev) => prev.filter((f) => f.source !== 'DEMO'));
          return;
        }

        if (event === 'FILING_STATUS' && data) {
          const updatedRow = data.filing || {
            id: data.filing_id,
            company_name: data.company || data.filing_id,
            quarter: data.quarter || '',
            status: data.status,
          };

          setFilings((prev) => upsertFilingList(prev, updatedRow));
          setSelectedFilingId((prev) => prev || updatedRow.id);
          return;
        }

        if (event === 'NEW_SUMMARY' && data && data.filing_id) {
          const summaryRecord = {
            filing_id: data.filing_id,
            summary: data.summary,
            summary_markdown: data.summary_markdown,
            model_used: data.model_used,
            input_tokens: data.input_tokens || 0,
            output_tokens: data.output_tokens || 0,
          };

          fetchedSummaryIdsRef.current.add(data.filing_id);
          setSummariesById((prev) => ({
            ...prev,
            [data.filing_id]: summaryRecord,
          }));

          if (data.filing) {
            setFilings((prev) => {
              const next = upsertFilingList(prev, data.filing);
              const anyActiveDemo = next.some(
                (f) =>
                  f.source === 'DEMO' &&
                  f.status !== 'COMPLETED' &&
                  f.status !== 'FAILED'
              );
              if (!anyActiveDemo) {
                setIsReplaying(false);
              }
              return next;
            });
          }

          setSelectedFilingId((prev) => prev || data.filing_id);
        }
      };

      ws.onclose = () => {
        if (pingInterval) {
          window.clearInterval(pingInterval);
          pingInterval = null;
        }
        if (!disposed) {
          setConnectionState('reconnecting');
          scheduleReconnect();
        }
      };

      ws.onerror = () => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.close();
        }
      };
    }

    function scheduleReconnect() {
      if (disposed) return;
      attempt += 1;
      if (attempt >= 4) {
        setConnectionState('offline');
      }
      const delay = Math.min(1000 * Math.pow(2, Math.min(attempt - 1, 3)), 8000);
      reconnectTimer = window.setTimeout(connect, delay);
    }

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      if (pingInterval) window.clearInterval(pingInterval);
      if (ws) ws.close();
    };
  }, []);

  const triggerDemoReplay = useCallback(async () => {
    try {
      setIsReplaying(true);
      const res = await fetch('/api/demo/replay', { method: 'POST' });
      if (!res.ok) {
        setIsReplaying(false);
      }
    } catch {
      setIsReplaying(false);
    }
  }, []);

  return {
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
    lastHeartbeat,
    triggerDemoReplay,
    reload: loadInitialData,
  };
}
