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

  // Mount REST API routes
  app.use('/api', createApiRouter(deps));

  // Return strict 404 JSON for unknown /api/* endpoints instead of SPA HTML
  app.use('/api', (req, res) => {
    res.status(404).json({
      error: `API route not found: ${req.method} ${req.originalUrl}`,
    });
  });

  // Fallback to React index.html for client-side routing
  app.use((req, res) => {
    const indexPath = path.join(clientDistPath, 'index.html');
    res.sendFile(indexPath, (err) => {
      if (err) {
        res.json({
          message: 'Finosauras Concall Pipeline API (Node.js)',
          docs: '/api/health',
          endpoints: [
            '/api/health',
            '/api/companies',
            '/api/filings',
            '/api/summaries/:id',
            '/api/demo/replay',
            '/ws/feed',
          ],
        });
      }
    });
  });

  // Express error boundary
  app.use((err, _req, res, _next) => {
    console.error(`[API Error] ${err.message}`);
    res.status(err.statusCode || 500).json({
      error: err.message || 'Internal Server Error',
    });
  });

  return app;
}

module.exports = createApp;
