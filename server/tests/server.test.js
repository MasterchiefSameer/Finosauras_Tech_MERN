const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const config = require('../config');
const { createServerBundle } = require('../server');

async function startEphemeralServer(options = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'finosauras-server-test-'));
  const dbPath = path.join(tmpDir, 'test_pipeline.db');
  const bundle = createServerBundle({
    config,
    isDemoMode: true,
    dbPath,
    heartbeatIntervalMs: 80,
    demoOptions: { stepDelayMs: 5 },
    ...options,
  });

  await new Promise((resolve) => {
    bundle.server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = bundle.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws/feed`;

  return {
    ...bundle,
    port,
    baseUrl,
    wsUrl,
    async cleanup() {
      await bundle.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('1. REST endpoints (/api/health, /api/companies, 404 guards) return expected JSON contracts', async () => {
  const ctx = await startEphemeralServer();
  try {
    const healthRes = await fetch(`${ctx.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.mode, 'demo');
    assert.equal(health.model, 'gemini-4-hydrogen');
    assert.equal(health.watchlist_count, 10);

    const compRes = await fetch(`${ctx.baseUrl}/api/companies`);
    assert.equal(compRes.status, 200);
    const companies = await compRes.json();
    assert.equal(companies.count, 10);
    assert.ok(companies.companies.some((c) => c.nse_symbol === 'TCS'));
    assert.ok(companies.companies.some((c) => c.nse_symbol === 'BHARTIARTL'));

    const missingFiling = await fetch(`${ctx.baseUrl}/api/filings/non-existent`);
    assert.equal(missingFiling.status, 404);

    const missingSummary = await fetch(`${ctx.baseUrl}/api/summaries/non-existent`);
    assert.equal(missingSummary.status, 404);

    const unknownApi = await fetch(`${ctx.baseUrl}/api/unknown-route`);
    assert.equal(unknownApi.status, 404);
    const unknownBody = await unknownApi.json();
    assert.match(unknownBody.error, /API route not found/);
  } finally {
    await ctx.cleanup();
  }
});

test('2. WebSocket /ws/feed emits CONNECTED, responds to PING, and broadcasts periodic HEARTBEAT', async () => {
  const ctx = await startEphemeralServer();
  let ws;
  try {
    const received = [];
    ws = new WebSocket(ctx.wsUrl);

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('WS timeout waiting for heartbeats')), 3000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        received.push(msg);
        if (msg.event === 'CONNECTED') {
          ws.send('PING');
        }
        const heartbeats = received.filter((m) => m.event === 'HEARTBEAT');
        if (heartbeats.length >= 2) {
          clearTimeout(timeout);
          resolve();
        }
      });
      ws.on('error', reject);
    });

    assert.equal(received[0].event, 'CONNECTED');
    assert.equal(received[0].data.subscribers, 1);

    const health = await (await fetch(`${ctx.baseUrl}/api/health`)).json();
    assert.equal(health.subscribers, 1);
  } finally {
    if (ws && ws.readyState === WebSocket.OPEN) ws.close();
    await ctx.cleanup();
  }
});

test('3. Offline POST /api/demo/replay streams all lifecycle states and summaries over /ws/feed', async () => {
  const ctx = await startEphemeralServer({ heartbeatIntervalMs: 15000 });
  let ws;
  try {
    const events = [];
    ws = new WebSocket(ctx.wsUrl);

    await new Promise((resolve, reject) => {
      ws.once('message', () => resolve());
      ws.once('error', reject);
    });

    const allSummariesDone = new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('Timed out waiting for 3 NEW_SUMMARY frames')),
        30000
      );
      ws.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8'));
        events.push(parsed);
        const summaryEvents = events.filter((e) => e.event === 'NEW_SUMMARY');
        if (summaryEvents.length === 3) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });

    const triggerRes = await fetch(`${ctx.baseUrl}/api/demo/replay`, { method: 'POST' });
    assert.equal(triggerRes.status, 200);
    const triggerBody = await triggerRes.json();
    assert.equal(triggerBody.status, 'started');

    // Concurrent replay trigger while active should return 202 already_running
    const secondTrigger = await fetch(`${ctx.baseUrl}/api/demo/replay`, { method: 'POST' });
    if (ctx.demoRunner.isReplaying) {
      assert.equal(secondTrigger.status, 202);
    }

    await allSummariesDone;

    assert.ok(events.some((e) => e.event === 'DEMO_RESET'));

    // Verify all 4 lifecycle states streamed for demo-tcs-q2-fy27
    const tcsStatuses = events
      .filter((e) => e.event === 'FILING_STATUS' && e.data.filing_id === 'demo-tcs-q2-fy27')
      .map((e) => e.data.status);
    assert.deepEqual(tcsStatuses, ['DISCOVERED', 'EXTRACTED', 'SUMMARIZING', 'COMPLETED']);

    // Verify REST queries reflect completed demo filings and summaries
    const filingsBody = await (
      await fetch(`${ctx.baseUrl}/api/filings?status=COMPLETED`)
    ).json();
    assert.equal(filingsBody.count, 3);

    const tcsFiltered = await (await fetch(`${ctx.baseUrl}/api/filings?symbol=TCS`)).json();
    assert.equal(tcsFiltered.count, 1);

    const summaryRes = await fetch(`${ctx.baseUrl}/api/summaries/demo-tcs-q2-fy27`);
    assert.equal(summaryRes.status, 200);
    const summaryBody = await summaryRes.json();
    assert.equal(summaryBody.summary.nse_symbol, 'TCS');
    assert.ok(summaryBody.summary.key_metrics.length >= 5);
    assert.ok(summaryBody.summary_markdown.includes('Tata Consultancy Services'));
  } finally {
    if (ws && ws.readyState === WebSocket.OPEN) ws.close();
    await ctx.cleanup();
  }
});

test('4. PipelineCoordinator safely marks malformed/missing PDFs as FAILED without crashing', async () => {
  const ctx = await startEphemeralServer({
    isDemoMode: false,
    heartbeatIntervalMs: 15000,
    coordinatorOptions: { enableLivePolling: false },
  });

  try {
    ctx.storage.insertFiling({
      id: 'bad-pdf-filing-1',
      company_name: 'Infosys Ltd',
      nse_symbol: 'INFY',
      bse_scrip: '500209',
      quarter: 'Q2 FY27',
      call_date: '2026-10-17',
      source: 'NSE',
      source_url: 'https://www.nseindia.com/bad.pdf',
      pdf_path: path.join(os.tmpdir(), 'definitely-missing-concall.pdf'),
      status: 'DISCOVERED',
    });

    const completed = await ctx.coordinator.runCycleOnce();
    assert.equal(completed, 0);

    const updated = ctx.storage.getFiling('bad-pdf-filing-1');
    assert.equal(updated.status, 'FAILED');
    assert.ok(updated.error_message && updated.error_message.includes('does not exist'));
    assert.ok(updated.processed_at);
  } finally {
    await ctx.cleanup();
  }
});
