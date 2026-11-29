const express = require('express');
const createHealthController = require('../controllers/health.controller');

function createHealthRouter(deps) {
  const router = express.Router();
  const controller = createHealthController(deps);

  router.get('/', controller.getHealth);

  return router;
}

module.exports = createHealthRouter;
