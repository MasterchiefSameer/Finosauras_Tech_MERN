const WebSocket = require('ws');

class WebSocketFeedManager {
  constructor() {
    this.clients = new Set();
    this.heartbeatInterval = null;
  }

  attachServer(server) {
    this.wss = new WebSocket.Server({ server, path: '/ws/feed' });

    this.wss.on('connection', (ws) => {
      this.clients.add(ws);
      ws.isAlive = true;

      // Send immediate welcome/connected event
      ws.send(
        JSON.stringify({
          event: 'CONNECTED',
          timestamp: new Date().toISOString(),
          data: {
            message: 'Connected to Finosauras Live Concall WebSocket Feed (Node.js)',
            subscribers: this.clients.size,
          },
        })
      );

      ws.on('pong', () => {
        ws.isAlive = true;
      });

      ws.on('close', () => {
        this.clients.delete(ws);
      });

      ws.on('error', () => {
        this.clients.delete(ws);
      });
    });

    // Start 15s heartbeat
    this.heartbeatInterval = setInterval(() => {
      for (const ws of this.clients) {
        if (ws.isAlive === false) {
          ws.terminate();
          this.clients.delete(ws);
          continue;
        }
        ws.isAlive = false;
        ws.ping();
      }
    }, 15000);
  }

  broadcast(event, data) {
    const payload = JSON.stringify({
      event,
      timestamp: new Date().toISOString(),
      data,
    });

    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
  }

  getSubscriberCount() {
    return this.clients.size;
  }

  close() {
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    if (this.wss) this.wss.close();
  }
}

module.exports = WebSocketFeedManager;
