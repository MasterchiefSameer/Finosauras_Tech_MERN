const express = require('express');
const createFilingController = require('../controllers/filing.controller');

function createFilingRouter(deps) {
  const router = express.Router();
  const controller = createFilingController(deps);

  router.get('/', controller.listFilings);
  router.get('/:id', controller.getFilingById);

  return router;
}

module.exports = createFilingRouter;
