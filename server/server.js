const http = require('http');
const path = require('path');
const defaultConfig = require('./config');
const Storage = require('./db/storage');
const WebSocketFeedManager = require('./services/websocket.service');
const DemoRunner = require('./services/demo.service');
const PipelineCoordinator = require('./services/coordinator.service');
const createApp = require('./app');

function createServerBundle({
  config = defaultConfig,
  isDemoMode = process.argv.includes('--demo'),
  dbPath = null,
  heartbeatIntervalMs = 15000,
  demoOptions = {},
  coordinatorOptions = {},
} = {}) {
  const resolvedDbPath =
    dbPath ||
    (isDemoMode ? path.resolve(config.dataDir, 'demo_pipeline.db') : config.dbPath);

  const storage = new Storage(resolvedDbPath);
  const wsManager = new WebSocketFeedManager({ heartbeatIntervalMs });
  const demoRunner = new DemoRunner(storage, wsManager, config, demoOptions);
  const coordinator = new PipelineCoordinator({
    config,
    storage,
    wsManager,
    enableLivePolling: !isDemoMode,
    ...coordinatorOptions,
  });

  const app = createApp({
    config,
    storage,
    wsManager,
    demoRunner,
    coordinator,
    isDemoMode,
    dbPath: resolvedDbPath,
  });

  const server = http.createServer(app);
  wsManager.attachServer(server);

  let closed = false;
  async function shutdown() {
    if (closed) return;
    closed = true;
    coordinator.stop();
    wsManager.close();
    await new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    });
    storage.close();
  }

  return {
    app,
    server,
    storage,
    wsManager,
    demoRunner,
    coordinator,
    isDemoMode,
    dbPath: resolvedDbPath,
    shutdown,
  };
}

if (require.main === module) {
  const bundle = createServerBundle();
  const { server, config = defaultConfig, isDemoMode, demoRunner, coordinator, shutdown } = {
    config: defaultConfig,
    ...bundle,
  };

  server.listen(config.port, config.host, () => {
    console.log(`
========================================================================
  Finosauras Concall Pipeline (Node.js & Express)
  Mode:       ${isDemoMode ? 'OFFLINE DEMO REPLAY' : 'LIVE WATCHER DAEMON'}
  Dashboard:  http://${config.host}:${config.port}
  REST APIs:  http://${config.host}:${config.port}/api/health
  WebSocket:  ws://${config.host}:${config.port}/ws/feed
========================================================================
    `);

    if (isDemoMode) {
      setTimeout(() => {
        demoRunner.runDemoPlayback().catch((err) => {
          console.error(`[Server] Initial demo playback failed: ${err.message}`);
        });
      }, 600);
    } else {
      if (!config.geminiApiKey) {
        console.warn(
          '[Server] Notice: GEMINI_API_KEY is not set in .env. Stage 1/2 will discover and extract filings; set GEMINI_API_KEY for live Stage 3 AI summarization or run `npm run demo` for offline playback.'
        );
      }
      coordinator.start();
    }
  });

  process.on('SIGINT', () => {
    shutdown().finally(() => process.exit(0));
  });
  process.on('SIGTERM', () => {
    shutdown().finally(() => process.exit(0));
  });
}

module.exports = { createServerBundle };
