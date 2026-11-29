const express = require('express');
const createHealthRouter = require('./health.routes');
const createCompanyRouter = require('./company.routes');
const createFilingRouter = require('./filing.routes');
const createSummaryRouter = require('./summary.routes');
const createDemoRouter = require('./demo.routes');

function createApiRouter(deps) {
  const router = express.Router();

  router.use('/health', createHealthRouter(deps));
  router.use('/companies', createCompanyRouter(deps));
  router.use('/filings', createFilingRouter(deps));
  router.use('/summaries', createSummaryRouter(deps));
  router.use('/demo', createDemoRouter(deps));

  return router;
}

module.exports = createApiRouter;
