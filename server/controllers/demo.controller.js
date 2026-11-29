function createDemoController({ demoRunner }) {
  return {
    replayDemo(req, res) {
      if (demoRunner.isReplaying) {
        return res.status(202).json({
          status: 'already_running',
          message: 'Demo playback stream is already in progress over WebSocket',
        });
      }

      demoRunner.runDemoPlayback().catch((err) => {
        console.error(`[DemoController] Demo replay error: ${err.message}`);
      });

      return res.json({
        status: 'started',
        message: 'Demo playback stream initiated over WebSocket',
      });
    },
  };
}

module.exports = createDemoController;
