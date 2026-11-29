const express = require('express');
const createSummaryController = require('../controllers/summary.controller');

function createSummaryRouter(deps) {
  const router = express.Router();
  const controller = createSummaryController(deps);

  router.get('/:id', controller.getSummaryByFilingId);

  return router;
}

module.exports = createSummaryRouter;
