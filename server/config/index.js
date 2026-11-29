const path = require('path');
const dotenv = require('dotenv');

// Load .env from server directory or project root
dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const DEFAULT_WATCHLIST = [
  {
    company_name: "Tata Consultancy Services Ltd",
    nse_symbol: "TCS",
    bse_scrip: "532540",
    sector: "IT",
  },
  {
    company_name: "Infosys Ltd",
    nse_symbol: "INFY",
    bse_scrip: "500209",
    sector: "IT",
  },
  {
    company_name: "HDFC Bank Ltd",
    nse_symbol: "HDFCBANK",
    bse_scrip: "500180",
    sector: "Banking",
  },
  {
    company_name: "ICICI Bank Ltd",
    nse_symbol: "ICICIBANK",
    bse_scrip: "532174",
    sector: "Banking",
  },
  {
    company_name: "Tata Motors Ltd",
    nse_symbol: "TATAMOTORS",
    bse_scrip: "500570",
    sector: "Automotive",
  },
  {
    company_name: "Maruti Suzuki India Ltd",
    nse_symbol: "MARUTI",
    bse_scrip: "532500",
    sector: "Automotive",
  },
  {
    company_name: "Sun Pharmaceutical Industries Ltd",
    nse_symbol: "SUNPHARMA",
    bse_scrip: "524715",
    sector: "Pharma",
  },
  {
    company_name: "Reliance Industries Ltd",
    nse_symbol: "RELIANCE",
    bse_scrip: "500325",
    sector: "Energy",
  },
  {
    company_name: "State Bank of India",
    nse_symbol: "SBIN",
    bse_scrip: "500112",
    sector: "Banking",
  },
  {
    company_name: "Bharti Airtel Ltd",
    nse_symbol: "BHARTIARTL",
    bse_scrip: "532454",
    sector: "Telecom",
  },
];

function resolveGeminiModel(rawModel) {
  const cleaned = String(rawModel || '').trim();
  if (!cleaned || /^gemini-(1\.5|2\.0|2\.5)/i.test(cleaned)) {
    return 'gemini-4-hydrogen';
  }
  return cleaned;
}

const config = {
  port: parseInt(process.env.PORT, 10) || 8000,
  host: process.env.HOST || '127.0.0.1',
  pollIntervalSeconds: Math.max(15, parseInt(process.env.POLL_INTERVAL_SECONDS, 10) || 30),
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: resolveGeminiModel(process.env.GEMINI_MODEL),
  resolveGeminiModel,
  projectRoot: path.resolve(__dirname, '../..'),
  dataDir: path.resolve(__dirname, '../../data'),
  rawTranscriptsDir: path.resolve(__dirname, '../../data/raw_transcripts'),
  samplesDir: path.resolve(__dirname, '../../data/samples'),
  dbPath: process.env.DB_PATH 
    ? (path.isAbsolute(process.env.DB_PATH) ? process.env.DB_PATH : path.resolve(__dirname, '..', process.env.DB_PATH))
    : path.resolve(__dirname, '../../data/pipeline.db'),
  watchlist: DEFAULT_WATCHLIST,
};

module.exports = config;
