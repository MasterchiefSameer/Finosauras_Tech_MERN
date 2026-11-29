const http = require('http');
const path = require('path');
const config = require('./config');
const Storage = require('./db/storage');
const WebSocketFeedManager = require('./services/websocket.service');
const DemoRunner = require('./services/demo.service');
const createApp = require('./app');

// Runtime mode & database path
const isDemoMode = process.argv.includes('--demo');
const dbPath = isDemoMode
  ? path.resolve(config.dataDir, 'demo_pipeline.db')
  : config.dbPath;

// Initialize core services
const storage = new Storage(dbPath);
const wsManager = new WebSocketFeedManager();
const demoRunner = new DemoRunner(storage, wsManager, config);

// Build Express application
const app = createApp({
  config,
  storage,
  wsManager,
  demoRunner,
  isDemoMode,
  dbPath,
});

// Create HTTP server & attach WebSocket feed
const server = http.createServer(app);
wsManager.attachServer(server);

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
    // Automatically trigger one demo playback on start
    setTimeout(() => {
      demoRunner.runDemoPlayback().catch(console.error);
    }, 1000);
  }
});
