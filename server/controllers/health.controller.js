function createHealthController({ isDemoMode, wsManager, dbPath, config, demoRunner, coordinator }) {
  return {
    getHealth(req, res) {
      res.json({
        status: 'ok',
        mode: isDemoMode ? 'demo' : 'live',
        subscribers: wsManager.getSubscriberCount(),
        database: dbPath,
        model: config.geminiModel,
        watchlist_count: Array.isArray(config.watchlist) ? config.watchlist.length : 0,
        replaying: Boolean(demoRunner && demoRunner.isReplaying),
        daemon_running: Boolean(coordinator && coordinator.isRunning),
      });
    },
  };
}

module.exports = createHealthController;
