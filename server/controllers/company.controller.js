function createCompanyController({ config }) {
  return {
    listCompanies(req, res) {
      res.json({
        count: config.watchlist.length,
        companies: config.watchlist,
      });
    },
  };
}

module.exports = createCompanyController;
