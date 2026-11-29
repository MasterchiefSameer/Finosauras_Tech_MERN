const express = require('express');
const cors = require('cors');
const path = require('path');
const createApiRouter = require('./routes');

function createApp(deps) {
  const app = express();
  app.use(cors());
  app.use(express.json());

  // Serve static frontend build if present
  const clientDistPath = path.resolve(__dirname, '../client/dist');
  app.use(express.static(clientDistPath));

  // Mount versioned/resource REST API routes
  app.use('/api', createApiRouter(deps));

  // Fallback to React index.html for client-side routing
  app.use((req, res) => {
    const indexPath = path.join(clientDistPath, 'index.html');
    res.sendFile(indexPath, (err) => {
      if (err) {
        res.json({
          message: 'Finosauras Concall Pipeline API (Node.js)',
          docs: '/api/health',
          endpoints: ['/api/health', '/api/companies', '/api/filings', '/ws/feed'],
        });
      }
    });
  });

  return app;
}

module.exports = createApp;
