const express = require('express');
const createDemoController = require('../controllers/demo.controller');

function createDemoRouter(deps) {
  const router = express.Router();
  const controller = createDemoController(deps);

  router.post('/replay', controller.replayDemo);

  return router;
}

module.exports = createDemoRouter;
