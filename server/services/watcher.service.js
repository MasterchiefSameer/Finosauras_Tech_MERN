const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { wrapper } = require('axios-cookiejar-support');
const { CookieJar } = require('tough-cookie');
const defaultConfig = require('../config');

const DEFAULT_BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cache-Control': 'no-cache',
  Pragma: 'no-cache',
};

const RETRYABLE_STATUS_CODES = new Set([401, 403, 429, 500, 502, 503, 504]);

const NSE_BASE_URL = 'https://www.nseindia.com';
const NSE_WARMUP_URL = 'https://www.nseindia.com/';
const NSE_REFERER_URL = 'https://www.nseindia.com/companies-listing/corporate-filings-announcements';
const NSE_ANNOUNCEMENTS_URL = 'https://www.nseindia.com/api/corporate-announcements';

const BSE_WARMUP_URL = 'https://www.bseindia.com/';
const BSE_ANNOUNCEMENTS_URL = 'https://api.bseindia.com/BseIndiaAPI/api/AnnSubCategoryGetData/w';
const BSE_LIVE_PDF_BASE = 'https://www.bseindia.com/xml-data/corpfiling/AttachLive';
const BSE_HIST_PDF_BASE = 'https://www.bseindia.com/xml-data/corpfiling/AttachHis';

const HARD_EXCLUDE_RE =
  /\b(annual\s+general\s+meeting|extraordinary\s+general\s+meeting|agm|egm|postal\s+ballot|scrutinizer|newspaper\s+publication|court\s+convened|nclt|press\s+release|investor\s+presentation|audio\s+recording|audio\s+link|video\s+recording|video\s+link|audio\s*\/\s*video)\b/i;

const SCHEDULE_OR_LINK_RE =
  /\b(schedule\s+of|intimation\s+of\s+schedule|prior\s+intimation|intimation\s+of\s+analyst|intimation\s+of\s+earnings|intimation\s+of\s+conference|webcast|link\s+to|link\s+of|outcome\s+of\s+analyst)\b/i;

const EXPLICIT_TRANSCRIPT_PHRASE_RE =
  /\b(transcript\s+of|earnings\s+call\s+transcript|concall\s+transcript|conference\s+call\s+transcript|submission\s+of\s+transcript|enclosed\s+herewith\s+(?:the\s+)?transcript)\b/i;

const POSITIVE_CONCALL_RE =
  /\b(transcript|concall|earnings\s+call|conference\s+call)\b/i;

const DIRECT_QUARTER_RE = /\bQ([1-4])\s*['’\-]?\s*(?:FY\s*)?(\d{2,4})\b/i;
const PERIOD_ENDED_RE =
  /ended\s+(june|jun|september|sept|sep|december|dec|march|mar)[a-z]*\s+\d{1,2},?\s+(20\d{2})/i;

const MONTH_MAP = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  may: '05',
  jun: '06',
  jul: '07',
  aug: '08',
  sep: '09',
  oct: '10',
  nov: '11',
  dec: '12',
};

class ExchangeScraperError extends Error {
  constructor(message, statusCode = null) {
    super(message);
    this.name = 'ExchangeScraperError';
    this.statusCode = statusCode;
  }
}

class InvalidPdfError extends ExchangeScraperError {
  constructor(message) {
    super(message);
    this.name = 'InvalidPdfError';
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isConcallTranscript(subject = '', details = '') {
  const combined = `${subject || ''} ${details || ''}`.trim();
  if (!combined) return false;

  if (HARD_EXCLUDE_RE.test(combined)) {
    return false;
  }

  const hasExplicitTranscript = EXPLICIT_TRANSCRIPT_PHRASE_RE.test(combined);
  if (SCHEDULE_OR_LINK_RE.test(combined) && !hasExplicitTranscript) {
    return false;
  }

  if (/\b(intimation|schedule|audio|recording|invite|invitation)\b/i.test(combined) && !/\btranscript\b/i.test(combined)) {
    return false;
  }

  const hasVerbatimCall = /\bverbatim\b/i.test(combined) && /\bcall\b/i.test(combined);
  return hasVerbatimCall || POSITIVE_CONCALL_RE.test(combined);
}

function extractQuarterLabel(text = '') {
  const direct = DIRECT_QUARTER_RE.exec(text || '');
  if (direct) {
    const qNum = direct[1];
    const fyShort = String(parseInt(direct[2], 10) % 100).padStart(2, '0');
    return `Q${qNum} FY${fyShort}`;
  }

  const ended = PERIOD_ENDED_RE.exec(text || '');
  if (ended) {
    const monthPrefix = ended[1].toLowerCase().slice(0, 3);
    const calYear = parseInt(ended[2], 10);
    if (monthPrefix === 'jun') return `Q1 FY${String((calYear + 1) % 100).padStart(2, '0')}`;
    if (monthPrefix === 'sep') return `Q2 FY${String((calYear + 1) % 100).padStart(2, '0')}`;
    if (monthPrefix === 'dec') return `Q3 FY${String((calYear + 1) % 100).padStart(2, '0')}`;
    return `Q4 FY${String(calYear % 100).padStart(2, '0')}`;
  }

  return '';
}

function isValidIsoDate(yearStr, monthStr, dayStr) {
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function normalizeCallDate(raw) {
  if (!raw || typeof raw !== 'string') {
    throw new Error(`Invalid call date: ${raw}`);
  }
  const cleaned = raw.trim();
  const datePart = cleaned.split(/[T\s]+/)[0];

  // YYYY-MM-DD
  let match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datePart);
  if (match && isValidIsoDate(match[1], match[2], match[3])) {
    return `${match[1]}-${match[2]}-${match[3]}`;
  }

  // DD-MMM-YYYY (e.g., 14-Oct-2026)
  match = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(datePart);
  if (match) {
    const day = match[1].padStart(2, '0');
    const month = MONTH_MAP[match[2].toLowerCase()];
    const year = match[3];
    if (month && isValidIsoDate(year, month, day)) {
      return `${year}-${month}-${day}`;
    }
  }

  // DD/MM/YYYY or DD-MM-YYYY
  match = /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/.exec(datePart);
  if (match) {
    const day = match[1].padStart(2, '0');
    const month = match[2].padStart(2, '0');
    const year = match[3];
    if (isValidIsoDate(year, month, day)) {
      return `${year}-${month}-${day}`;
    }
  }

  throw new Error(`Unrecognized exchange date format: "${raw}"`);
}

function formatDmyDash(dateObj) {
  const dd = String(dateObj.getUTCDate()).padStart(2, '0');
  const mm = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = dateObj.getUTCFullYear();
  return `${dd}-${mm}-${yyyy}`;
}

function formatYmdCompact(dateObj) {
  const dd = String(dateObj.getUTCDate()).padStart(2, '0');
  const mm = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = dateObj.getUTCFullYear();
  return `${yyyy}${mm}${dd}`;
}

function buildBsePdfUrls(attachmentName) {
  const cleanName = String(attachmentName || '').trim().replace(/^\/+/, '');
  if (!cleanName) return { primaryUrl: '', fallbackUrl: '' };
  return {
    primaryUrl: `${BSE_LIVE_PDF_BASE}/${cleanName}`,
    fallbackUrl: `${BSE_HIST_PDF_BASE}/${cleanName}`,
  };
}

function computeFilingId(nseSymbol, bseScrip, callDate) {
  const companyKey = (String(nseSymbol || '').trim().toUpperCase() || String(bseScrip || '').trim()).toLowerCase();
  const digest = crypto.createHash('sha256').update(`${companyKey}:${callDate}`).digest('hex').slice(0, 8);
  return `${companyKey}-${callDate}-${digest}`;
}

function isSameCompany(left, right) {
  if (left.nse_symbol && right.nse_symbol && left.nse_symbol === right.nse_symbol) {
    return true;
  }
  return Boolean(left.bse_scrip && right.bse_scrip && left.bse_scrip === right.bse_scrip);
}

function isWithinDateWindow(dateA, dateB, windowDays) {
  const msPerDay = 24 * 60 * 60 * 1000;
  const utcA = Date.parse(`${dateA}T00:00:00Z`);
  const utcB = Date.parse(`${dateB}T00:00:00Z`);
  if (Number.isNaN(utcA) || Number.isNaN(utcB)) return false;
  return Math.abs(utcA - utcB) <= windowDays * msPerDay;
}

function deduplicateFilings(candidates, storage = null, dateWindowDays = 2) {
  const ordered = [...candidates].sort((a, b) => {
    if (a.call_date !== b.call_date) return a.call_date.localeCompare(b.call_date);
    const rankA = a.source === 'NSE' ? 0 : 1;
    const rankB = b.source === 'NSE' ? 0 : 1;
    return rankA - rankB;
  });

  const accepted = [];
  for (const candidate of ordered) {
    const inBatchDup = accepted.some(
      (existing) =>
        isSameCompany(existing, candidate) &&
        isWithinDateWindow(existing.call_date, candidate.call_date, dateWindowDays)
    );
    if (inBatchDup) continue;

    if (storage && typeof storage.findDuplicateFiling === 'function') {
      const dbDup = storage.findDuplicateFiling({
        call_date: candidate.call_date,
        nse_symbol: candidate.nse_symbol || '',
        bse_scrip: candidate.bse_scrip || '',
        date_window_days: dateWindowDays,
      });
      if (dbDup) continue;
    }

    accepted.push(candidate);
  }

  return accepted;
}

class ExchangeSession {
  constructor({
    timeout = 25000,
    maxRetries = 3,
    baseBackoffMs = 1500,
    sleepFn = defaultSleep,
    jitterFn = () => 50 + Math.floor(Math.random() * 300),
    httpClient = null,
  } = {}) {
    this.jar = new CookieJar();
    this.maxRetries = maxRetries;
    this.baseBackoffMs = baseBackoffMs;
    this.sleepFn = sleepFn;
    this.jitterFn = jitterFn;
    this.warmedOrigins = new Set();

    this.client =
      httpClient ||
      wrapper(
        axios.create({
          jar: this.jar,
          withCredentials: true,
          timeout,
          maxRedirects: 5,
          validateStatus: () => true,
          headers: { ...DEFAULT_BROWSER_HEADERS },
        })
      );
  }

  computeBackoffMs(attempt, retryAfterHeader = null) {
    if (retryAfterHeader !== null && retryAfterHeader !== undefined) {
      const parsedSeconds = Number(retryAfterHeader);
      if (Number.isFinite(parsedSeconds) && parsedSeconds > 0) {
        return Math.min(parsedSeconds * 1000, 60000);
      }
    }
    return this.baseBackoffMs * Math.pow(2, attempt) + this.jitterFn();
  }

  async warmCookies(warmUrl, { force = false } = {}) {
    if (!warmUrl) return;
    const originKey = new URL(warmUrl).origin;
    if (this.warmedOrigins.has(originKey) && !force) {
      return;
    }

    try {
      await this.client.get(warmUrl, {
        headers: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          Referer: 'https://www.google.com/',
        },
        validateStatus: () => true,
      });
    } catch (_err) {
      // Initial warm-up network hiccups are retried on subsequent API requests
    }
    this.warmedOrigins.add(originKey);
  }

  async requestWithRetry(url, options = {}, { warmUrl = null, referer = null } = {}) {
    if (warmUrl) {
      await this.warmCookies(warmUrl);
    }

    const mergedHeaders = {
      ...DEFAULT_BROWSER_HEADERS,
      ...(referer ? { Referer: referer } : {}),
      ...(options.headers || {}),
    };

    let lastError = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      let response;
      try {
        response = await this.client.get(url, {
          ...options,
          headers: mergedHeaders,
          validateStatus: () => true,
        });
      } catch (err) {
        lastError = err;
        if (attempt >= this.maxRetries) break;
        const delayMs = this.computeBackoffMs(attempt);
        await this.sleepFn(delayMs);
        continue;
      }

      if (response.status === 200) {
        return response;
      }

      if (RETRYABLE_STATUS_CODES.has(response.status) && attempt < this.maxRetries) {
        const retryAfter = response.headers ? response.headers['retry-after'] : null;
        const delayMs = this.computeBackoffMs(attempt, retryAfter);
        await this.sleepFn(delayMs);

        if ((response.status === 401 || response.status === 403) && warmUrl) {
          await this.warmCookies(warmUrl, { force: true });
        }
        continue;
      }

      throw new ExchangeScraperError(`HTTP ${response.status} from ${url}`, response.status);
    }

    throw new ExchangeScraperError(
      `Request failed after ${this.maxRetries + 1} attempts for ${url}: ${
        lastError ? lastError.message : 'unknown error'
      }`
    );
  }

  async getJson(url, { params = undefined, warmUrl = null, referer = null, headers = {} } = {}) {
    const response = await this.requestWithRetry(
      url,
      { params, headers, responseType: 'json' },
      { warmUrl, referer }
    );

    let payload = response.data;
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch (_err) {
        throw new ExchangeScraperError(`Non-JSON response from ${url}`);
      }
    }
    return payload;
  }

  async downloadPdfAtomic(url, destPath, { fallbackUrls = [], warmUrl = null, referer = null } = {}) {
    const urlsToTry = [url, ...fallbackUrls].filter(Boolean);
    if (urlsToTry.length === 0) {
      throw new ExchangeScraperError('No PDF URL provided for download');
    }

    const parentDir = path.dirname(destPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    const tmpPath = `${destPath}.tmp`;
    let lastErr = null;

    for (const candidateUrl of urlsToTry) {
      try {
        const response = await this.requestWithRetry(
          candidateUrl,
          {
            responseType: 'arraybuffer',
            headers: { Accept: 'application/pdf,*/*;q=0.8' },
          },
          { warmUrl, referer }
        );

        const buffer = Buffer.isBuffer(response.data)
          ? response.data
          : Buffer.from(response.data || []);

        const headerSlice = buffer.subarray(0, 32);
        if (!headerSlice.includes(Buffer.from('%PDF-'))) {
          throw new InvalidPdfError(`Downloaded payload from ${candidateUrl} lacks %PDF- signature`);
        }

        fs.writeFileSync(tmpPath, buffer);
        fs.renameSync(tmpPath, destPath);
        return destPath;
      } catch (err) {
        lastErr = err;
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      }
    }

    throw lastErr || new ExchangeScraperError(`Failed to download PDF to ${destPath}`);
  }
}

class NseClient {
  constructor(session = new ExchangeSession()) {
    this.session = session;
    this.warmupUrl = NSE_WARMUP_URL;
    this.refererUrl = NSE_REFERER_URL;
  }

  async ensureWarmed() {
    await this.session.warmCookies(this.warmupUrl);
  }

  async fetchCompanyFilings(target, { lookbackDays = 90, now = new Date() } = {}) {
    const normalizedTarget =
      typeof target === 'string'
        ? { company_name: target, nse_symbol: target, bse_scrip: '' }
        : target;

    const toDate = new Date(now.getTime());
    const fromDate = new Date(now.getTime() - lookbackDays * 24 * 60 * 60 * 1000);

    const payload = await this.session.getJson(NSE_ANNOUNCEMENTS_URL, {
      params: {
        index: 'equities',
        symbol: normalizedTarget.nse_symbol,
        from_date: formatDmyDash(fromDate),
        to_date: formatDmyDash(toDate),
      },
      warmUrl: this.warmupUrl,
      referer: this.refererUrl,
    });

    if (!Array.isArray(payload)) {
      throw new ExchangeScraperError(`Expected array payload from NSE for ${normalizedTarget.nse_symbol}`);
    }

    const results = [];
    for (const row of payload) {
      if (!row || typeof row !== 'object') continue;
      const desc = String(row.desc || '').trim();
      const headline = String(row.attchmntText || '').trim();
      const pdfUrl = String(row.attchmntFile || '').trim();

      if (!pdfUrl || !pdfUrl.toLowerCase().endsWith('.pdf')) continue;
      if (!isConcallTranscript(desc, headline)) continue;

      const rawDt = String(row.an_dt || row.exchdisstime || '').trim();
      let callDate;
      try {
        callDate = normalizeCallDate(rawDt);
      } catch (_err) {
        continue;
      }

      const quarter = extractQuarterLabel(`${desc} ${headline}`);
      const nseSymbol = normalizedTarget.nse_symbol || String(row.symbol || '').trim();
      const bseScrip = normalizedTarget.bse_scrip || '';

      results.push({
        id: computeFilingId(nseSymbol, bseScrip, callDate),
        company_name: normalizedTarget.company_name || row.sm_name || nseSymbol,
        nse_symbol: nseSymbol,
        bse_scrip: bseScrip,
        quarter,
        call_date: callDate,
        source: 'NSE',
        source_url: pdfUrl,
        fallback_url: '',
        headline: headline || desc,
      });
    }

    return results;
  }

  async fetchAnnouncements(symbolOrTarget, options = {}) {
    return this.fetchCompanyFilings(symbolOrTarget, options);
  }
}

class BseClient {
  constructor(session = new ExchangeSession()) {
    this.session = session;
    this.warmupUrl = BSE_WARMUP_URL;
    this.refererUrl = BSE_WARMUP_URL;
  }

  async ensureWarmed() {
    await this.session.warmCookies(this.warmupUrl);
  }

  async fetchCompanyFilings(target, { lookbackDays = 90, now = new Date() } = {}) {
    const normalizedTarget =
      typeof target === 'string'
        ? { company_name: target, nse_symbol: '', bse_scrip: String(target) }
        : target;

    const toDate = new Date(now.getTime());
    const fromDate = new Date(now.getTime() - Math.min(lookbackDays, 364) * 24 * 60 * 60 * 1000);

    const payload = await this.session.getJson(BSE_ANNOUNCEMENTS_URL, {
      params: {
        pageno: 1,
        strCat: 'Company Update',
        strPrevDate: formatYmdCompact(fromDate),
        strScrip: normalizedTarget.bse_scrip,
        strSearch: 'P',
        strToDate: formatYmdCompact(toDate),
        strType: 'C',
        subcategory: 'Earnings Call Transcript',
      },
      warmUrl: this.warmupUrl,
      referer: this.refererUrl,
      headers: { Origin: 'https://www.bseindia.com' },
    });

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new ExchangeScraperError(`Expected object payload from BSE for ${normalizedTarget.bse_scrip}`);
    }

    const rows = Array.isArray(payload.Table) ? payload.Table : [];
    const results = [];

    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const attachment = String(row.ATTACHMENTNAME || '').trim();
      if (!attachment || !attachment.toLowerCase().endsWith('.pdf')) continue;

      const newsSub = String(row.NEWSSUB || '').trim();
      const headline = String(row.HEADLINE || '').trim();
      const category = String(row.SUBCATNAME || row.CATEGORYNAME || newsSub).trim();
      const combinedHeadline = `${newsSub} ${headline}`.trim();

      if (!isConcallTranscript(category, combinedHeadline)) continue;

      const rawDt = String(row.NEWS_DT || row.DT_TM || '').trim();
      let callDate;
      try {
        callDate = normalizeCallDate(rawDt);
      } catch (_err) {
        continue;
      }

      const { primaryUrl, fallbackUrl } = buildBsePdfUrls(attachment);
      const quarter = extractQuarterLabel(combinedHeadline);
      const nseSymbol = normalizedTarget.nse_symbol || '';
      const bseScrip = normalizedTarget.bse_scrip || String(row.SCRIP_CD || '').trim();

      results.push({
        id: computeFilingId(nseSymbol, bseScrip, callDate),
        company_name: normalizedTarget.company_name || row.SLONGNAME || bseScrip,
        nse_symbol: nseSymbol,
        bse_scrip: bseScrip,
        quarter,
        call_date: callDate,
        source: 'BSE',
        source_url: primaryUrl,
        fallback_url: fallbackUrl,
        headline: headline || newsSub,
      });
    }

    return results;
  }

  async fetchAnnouncements(scripOrTarget, options = {}) {
    return this.fetchCompanyFilings(scripOrTarget, options);
  }
}

class WatcherIngester {
  constructor({
    storage,
    config = defaultConfig,
    session = new ExchangeSession(),
    nseClient = null,
    bseClient = null,
    interRequestDelayMs = 750,
    sleepFn = defaultSleep,
  }) {
    this.storage = storage;
    this.config = config;
    this.session = session;
    this.nseClient = nseClient || new NseClient(session);
    this.bseClient = bseClient || new BseClient(session);
    this.interRequestDelayMs = interRequestDelayMs;
    this.sleepFn = sleepFn;
  }

  async pollExchangeWatchlist(client, watchlist, { lookbackDays = 90, now = new Date() } = {}) {
    const discovered = [];
    for (let i = 0; i < watchlist.length; i += 1) {
      if (i > 0 && this.interRequestDelayMs > 0) {
        await this.sleepFn(this.interRequestDelayMs);
      }
      try {
        const companyFilings = await client.fetchCompanyFilings(watchlist[i], { lookbackDays, now });
        discovered.push(...companyFilings);
      } catch (err) {
        console.warn(
          `[Watcher] Poll warning for ${watchlist[i].nse_symbol || watchlist[i].bse_scrip}: ${err.message}`
        );
      }
    }
    return discovered;
  }

  async pollOnce({ lookbackDays = 90, now = new Date(), maxDownloads = null } = {}) {
    const watchlist = this.config.watchlist || [];
    const rawDir =
      this.config.rawTranscriptsDir || path.resolve(this.config.dataDir, 'raw_transcripts');

    if (!fs.existsSync(rawDir)) {
      fs.mkdirSync(rawDir, { recursive: true });
    }

    const [nseFilings, bseFilings] = await Promise.all([
      this.pollExchangeWatchlist(this.nseClient, watchlist, { lookbackDays, now }),
      this.pollExchangeWatchlist(this.bseClient, watchlist, { lookbackDays, now }),
    ]);

    const combined = [...nseFilings, ...bseFilings];
    let uniqueNew = deduplicateFilings(combined, this.storage, 2);
    if (typeof maxDownloads === 'number' && maxDownloads >= 0) {
      uniqueNew = uniqueNew.slice(0, maxDownloads);
    }

    const ingested = [];
    for (const filing of uniqueNew) {
      const filingId = filing.id || computeFilingId(filing.nse_symbol, filing.bse_scrip, filing.call_date);
      const destPdfPath = path.join(rawDir, `${filingId}.pdf`);
      const warmUrl = filing.source === 'NSE' ? NSE_WARMUP_URL : BSE_WARMUP_URL;
      const referer = filing.source === 'NSE' ? NSE_REFERER_URL : BSE_WARMUP_URL;
      const fallbackUrls = filing.fallback_url ? [filing.fallback_url] : [];

      try {
        await this.session.downloadPdfAtomic(filing.source_url, destPdfPath, {
          fallbackUrls,
          warmUrl,
          referer,
        });
      } catch (err) {
        console.warn(`[Watcher] Failed PDF download for ${filingId}: ${err.message}`);
        continue;
      }

      const record = {
        id: filingId,
        company_name: filing.company_name,
        nse_symbol: filing.nse_symbol || '',
        bse_scrip: filing.bse_scrip || '',
        quarter: filing.quarter || '',
        call_date: filing.call_date,
        source: filing.source,
        source_url: filing.source_url,
        pdf_path: destPdfPath,
        status: 'DISCOVERED',
        discovered_at: new Date().toISOString(),
      };

      const info = this.storage.insertFiling(record);
      if (info.changes === 1) {
        ingested.push(this.storage.getFiling(filingId));
      }
    }

    return ingested;
  }
}

module.exports = {
  ExchangeSession,
  ExchangeScraperError,
  InvalidPdfError,
  NseClient,
  BseClient,
  WatcherIngester,
  isConcallTranscript,
  extractQuarterLabel,
  normalizeCallDate,
  buildBsePdfUrls,
  computeFilingId,
  deduplicateFilings,
};
