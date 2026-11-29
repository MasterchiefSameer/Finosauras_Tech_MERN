const express = require('express');
const createCompanyController = require('../controllers/company.controller');

function createCompanyRouter(deps) {
  const router = express.Router();
  const controller = createCompanyController(deps);

  router.get('/', controller.listCompanies);

  return router;
}

module.exports = createCompanyRouter;
