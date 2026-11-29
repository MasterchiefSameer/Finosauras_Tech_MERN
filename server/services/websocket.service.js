const WebSocket = require('ws');

class WebSocketFeedManager {
  constructor({ heartbeatIntervalMs = 15000 } = {}) {
    this.clients = new Set();
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.heartbeatInterval = null;
    this.wss = null;
  }

  sendSafe(ws, obj) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
      return true;
    } catch (_err) {
      this.clients.delete(ws);
      try {
        ws.terminate();
      } catch (_ignore) {
        // Ignore secondary termination error
      }
      return false;
    }
  }

  attachServer(server) {
    this.wss = new WebSocket.Server({ server, path: '/ws/feed' });

    this.wss.on('connection', (ws) => {
      this.clients.add(ws);
      ws.isAlive = true;

      this.sendSafe(ws, {
        event: 'CONNECTED',
        timestamp: new Date().toISOString(),
        data: {
          message: 'Connected to Finosauras Live Concall WebSocket Feed (Node.js)',
          subscribers: this.clients.size,
        },
      });

      ws.on('pong', () => {
        ws.isAlive = true;
      });

      ws.on('message', (raw) => {
        ws.isAlive = true;
        const text = Buffer.isBuffer(raw) ? raw.toString('utf8').trim() : String(raw || '').trim();
        let isPing = text.toUpperCase() === 'PING';
        if (!isPing && text.startsWith('{')) {
          try {
            const parsed = JSON.parse(text);
            const msgType = String(parsed.type || parsed.event || '').toUpperCase();
            isPing = msgType === 'PING';
          } catch (_err) {
            isPing = false;
          }
        }

        if (isPing) {
          this.sendSafe(ws, {
            event: 'HEARTBEAT',
            timestamp: new Date().toISOString(),
            data: { subscribers: this.clients.size },
          });
        }
      });

      ws.on('close', () => {
        this.clients.delete(ws);
      });

      ws.on('error', () => {
        this.clients.delete(ws);
      });
    });

    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
    }

    this.heartbeatInterval = setInterval(() => {
      const heartbeatFrame = JSON.stringify({
        event: 'HEARTBEAT',
        timestamp: new Date().toISOString(),
        data: { subscribers: this.clients.size },
      });

      for (const ws of Array.from(this.clients)) {
        if (ws.isAlive === false) {
          this.clients.delete(ws);
          try {
            ws.terminate();
          } catch (_err) {
            // Ignore termination error
          }
          continue;
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch (_err) {
          this.clients.delete(ws);
          continue;
        }
        this.sendSafe(ws, heartbeatFrame);
      }
    }, this.heartbeatIntervalMs);
  }

  broadcast(event, data) {
    const payload = JSON.stringify({
      event,
      timestamp: new Date().toISOString(),
      data,
    });

    let delivered = 0;
    for (const ws of Array.from(this.clients)) {
      if (this.sendSafe(ws, payload)) {
        delivered += 1;
      }
    }
    return delivered;
  }

  getSubscriberCount() {
    return this.clients.size;
  }

  close() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    for (const ws of Array.from(this.clients)) {
      try {
        ws.terminate();
      } catch (_err) {
        // Ignore close cleanup error
      }
    }
    this.clients.clear();
    if (this.wss) {
      this.wss.close();
      this.wss = null;
    }
  }
}

module.exports = WebSocketFeedManager;
