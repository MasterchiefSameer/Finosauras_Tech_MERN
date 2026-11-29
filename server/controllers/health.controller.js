function createHealthController({ isDemoMode, wsManager, dbPath, config }) {
  return {
    getHealth(req, res) {
      res.json({
        status: 'ok',
        mode: isDemoMode ? 'demo' : 'live',
        subscribers: wsManager.getSubscriberCount(),
        database: dbPath,
        model: config.geminiModel,
      });
    },
  };
}

module.exports = createHealthController;
