function createDemoController({ demoRunner }) {
  return {
    replayDemo(req, res) {
      demoRunner.runDemoPlayback().catch(console.error);
      res.json({
        status: 'started',
        message: 'Demo playback stream initiated over WebSocket',
      });
    },
  };
}

module.exports = createDemoController;
