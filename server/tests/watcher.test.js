const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const Storage = require('../db/storage');
const config = require('../config');
const {
  ExchangeSession,
  InvalidPdfError,
  NseClient,
  BseClient,
  WatcherIngester,
  isConcallTranscript,
  extractQuarterLabel,
  normalizeCallDate,
  buildBsePdfUrls,
  deduplicateFilings,
} = require('../services/watcher.service');

test('1. Strict concall transcript keyword classifier', () => {
  // Positive transcripts
  assert.equal(isConcallTranscript('Analysts/Institutional Investor Meet/Con. Call Updates', 'Earnings Call Transcript for Q2 FY27'), true);
  assert.equal(isConcallTranscript('Intimation under Reg 30', 'Submission of Transcript of Earnings Conference Call held on Oct 14, 2026'), true);
  assert.equal(isConcallTranscript('Company Update', 'Concall Transcript - Quarter ended September 30, 2026'), true);
  assert.equal(isConcallTranscript('Updates', 'Verbatim record of Q2 investor call'), true);

  // Negative false positives (schedules, audio links, AGMs, presentations, press releases)
  assert.equal(isConcallTranscript('Analysts Meet', 'Intimation of Schedule of Earnings Call for Q2 FY27'), false);
  assert.equal(isConcallTranscript('Company Update', 'Audio Recording Link of Earnings Conference Call'), false);
  assert.equal(isConcallTranscript('Company Update', 'Link to Webcast of Q2 Concall'), false);
  assert.equal(isConcallTranscript('Shareholders Meeting', 'Transcript of 31st Annual General Meeting (AGM)'), false);
  assert.equal(isConcallTranscript('Investor Presentation', 'Investor Presentation for Q2 FY27 Earnings Call'), false);
  assert.equal(isConcallTranscript('Press Release', 'Press Release on Q2 Financial Results and Concall'), false);
  assert.equal(isConcallTranscript('Postal Ballot', 'Scrutinizer Report on Postal Ballot'), false);
});

test('2. Date normalization and Indian fiscal quarter extraction', () => {
  assert.equal(normalizeCallDate('14-Oct-2026 16:00:08'), '2026-10-14');
  assert.equal(normalizeCallDate('2026-10-14T15:55:38.44'), '2026-10-14');
  assert.equal(normalizeCallDate('14/10/2026'), '2026-10-14');
  assert.throws(() => normalizeCallDate('31-Feb-2026'), /Unrecognized exchange date/);

  assert.equal(extractQuarterLabel('Earnings Call Transcript for Q2 FY2027'), 'Q2 FY27');
  assert.equal(extractQuarterLabel('Transcript for quarter ended September 30, 2026'), 'Q2 FY27');
  assert.equal(extractQuarterLabel('Transcript for quarter ended March 31, 2026'), 'Q4 FY26');
});

test('3. ExchangeSession cookie warming, 403 re-warm, and 429 Retry-After backoff', async () => {
  const calls = [];
  const sleeps = [];
  let apiAttempt = 0;

  const mockHttp = {
    async get(url, opts) {
      calls.push({ url, headers: opts.headers });
      if (url === 'https://www.nseindia.com/' || url === 'https://www.bseindia.com/') {
        return { status: 200, data: '<html>ok</html>', headers: {} };
      }
      apiAttempt += 1;
      if (apiAttempt === 1) {
        return { status: 403, data: 'Forbidden', headers: {} };
      }
      if (apiAttempt === 2) {
        return { status: 429, data: 'Too Many Requests', headers: { 'retry-after': '2' } };
      }
      return { status: 200, data: [{ ok: true }], headers: {} };
    },
  };

  const session = new ExchangeSession({
    httpClient: mockHttp,
    sleepFn: async (ms) => sleeps.push(ms),
    jitterFn: () => 100,
    baseBackoffMs: 500,
  });

  // Verify tough-cookie jar exists on default session too
  const realSession = new ExchangeSession();
  assert.ok(realSession.jar && typeof realSession.jar.getCookies === 'function');

  await session.warmCookies('https://www.bseindia.com/');
  const data = await session.getJson('https://www.nseindia.com/api/corporate-announcements', {
    warmUrl: 'https://www.nseindia.com/',
    referer: 'https://www.nseindia.com/companies-listing/corporate-filings-announcements',
  });

  assert.deepEqual(data, [{ ok: true }]);
  // Initial BSE warm + initial NSE warm + API(403) + forced NSE re-warm + API(429) + API(200)
  const nseWarms = calls.filter((c) => c.url === 'https://www.nseindia.com/');
  const bseWarms = calls.filter((c) => c.url === 'https://www.bseindia.com/');
  assert.equal(bseWarms.length, 1);
  assert.equal(nseWarms.length, 2, 'Should re-warm NSE homepage cookies after HTTP 403');
  assert.equal(sleeps[0], 600, 'First backoff: 500 * 2^0 + 100 jitter');
  assert.equal(sleeps[1], 2000, 'Second backoff honors Retry-After: 2s');
});

test('4. Cross-exchange deduplication (±2 days) in-batch and against SQLite', () => {
  const storage = new Storage(':memory:');

  // Pre-existing filing in SQLite for HDFCBANK on 2026-10-19
  storage.insertFiling({
    id: 'hdfcbank-2026-10-19-existing',
    company_name: 'HDFC Bank Ltd',
    nse_symbol: 'HDFCBANK',
    bse_scrip: '500180',
    quarter: 'Q2 FY27',
    call_date: '2026-10-19',
    source: 'NSE',
    source_url: 'https://www.nseindia.com/hdfc.pdf',
  });

  const batch = [
    // TCS filed on both NSE (Oct 14) and BSE (Oct 15, +1 day) -> only NSE kept
    {
      company_name: 'Tata Consultancy Services Ltd',
      nse_symbol: 'TCS',
      bse_scrip: '532540',
      call_date: '2026-10-15',
      source: 'BSE',
      source_url: 'https://www.bseindia.com/tcs.pdf',
    },
    {
      company_name: 'Tata Consultancy Services Ltd',
      nse_symbol: 'TCS',
      bse_scrip: '532540',
      call_date: '2026-10-14',
      source: 'NSE',
      source_url: 'https://www.nseindia.com/tcs.pdf',
    },
    // HDFCBANK on BSE Oct 21 (+2 days from SQLite record) -> deduplicated against DB
    {
      company_name: 'HDFC Bank Ltd',
      nse_symbol: 'HDFCBANK',
      bse_scrip: '500180',
      call_date: '2026-10-21',
      source: 'BSE',
      source_url: 'https://www.bseindia.com/hdfc.pdf',
    },
    // BHARTIARTL (10th watchlist company) -> new unique filing
    {
      company_name: 'Bharti Airtel Ltd',
      nse_symbol: 'BHARTIARTL',
      bse_scrip: '532454',
      call_date: '2026-10-28',
      source: 'BSE',
      source_url: 'https://www.bseindia.com/airtel.pdf',
    },
  ];

  const unique = deduplicateFilings(batch, storage, 2);
  assert.equal(unique.length, 2);
  assert.equal(unique[0].nse_symbol, 'TCS');
  assert.equal(unique[0].source, 'NSE');
  assert.equal(unique[1].nse_symbol, 'BHARTIARTL');

  storage.close();
});

test('5. Atomic PDF signature validation, BSE AttachHis fallback, and WatcherIngester.pollOnce()', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'finosauras-watcher-test-'));
  const storage = new Storage(':memory:');

  try {
    assert.equal(config.watchlist.length, 10, 'Watchlist should have 10 target companies');
    const { primaryUrl, fallbackUrl } = buildBsePdfUrls('airtel_q2.pdf');

    const mockHttp = {
      async get(url) {
        if (url.endsWith('nseindia.com/') || url.endsWith('bseindia.com/')) {
          return { status: 200, data: '<html>warm</html>', headers: {} };
        }
        if (url.includes('corporate-announcements')) {
          return { status: 200, data: [], headers: {} };
        }
        if (url.includes('AnnSubCategoryGetData')) {
          return { status: 200, data: { Table: [] }, headers: {} };
        }
        if (url === 'https://example.com/fake.pdf') {
          return { status: 200, data: Buffer.from('<html>Error 404 Not a PDF</html>'), headers: {} };
        }
        if (url === primaryUrl) {
          return { status: 404, data: Buffer.from('Not in AttachLive'), headers: {} };
        }
        if (url === fallbackUrl) {
          return { status: 200, data: Buffer.from('%PDF-1.7\nMock Airtel Transcript Content\n%%EOF'), headers: {} };
        }
        return { status: 404, data: 'Not found', headers: {} };
      },
    };

    const session = new ExchangeSession({
      httpClient: mockHttp,
      sleepFn: async () => {},
      maxRetries: 1,
    });

    // Reject HTML masquerading as PDF and leave zero .tmp files
    const badDest = path.join(tmpDir, 'bad.pdf');
    await assert.rejects(
      () => session.downloadPdfAtomic('https://example.com/fake.pdf', badDest),
      InvalidPdfError
    );
    assert.equal(fs.existsSync(badDest), false);
    assert.equal(fs.existsSync(`${badDest}.tmp`), false);

    // End-to-end WatcherIngester pollOnce with BSE AttachLive -> AttachHis fallback
    const mockNseClient = {
      async fetchCompanyFilings(target) {
        if (target.nse_symbol !== 'BHARTIARTL') return [];
        return [
          {
            id: 'bhartiartl-2026-10-28-test01',
            company_name: target.company_name,
            nse_symbol: target.nse_symbol,
            bse_scrip: target.bse_scrip,
            quarter: 'Q2 FY27',
            call_date: '2026-10-28',
            source: 'BSE',
            source_url: primaryUrl,
            fallback_url: fallbackUrl,
          },
        ];
      },
    };
    const mockBseClient = {
      async fetchCompanyFilings(target) {
        if (target.bse_scrip !== '532454') return [];
        // Duplicate within +1 day on second exchange -> should be deduplicated
        return [
          {
            id: 'bhartiartl-2026-10-29-test02',
            company_name: target.company_name,
            nse_symbol: target.nse_symbol,
            bse_scrip: target.bse_scrip,
            quarter: 'Q2 FY27',
            call_date: '2026-10-29',
            source: 'BSE',
            source_url: primaryUrl,
            fallback_url: fallbackUrl,
          },
        ];
      },
    };

    const ingester = new WatcherIngester({
      storage,
      config: { ...config, rawTranscriptsDir: tmpDir },
      session,
      nseClient: mockNseClient,
      bseClient: mockBseClient,
      interRequestDelayMs: 0,
    });

    const ingested = await ingester.pollOnce();
    assert.equal(ingested.length, 1);
    assert.equal(ingested[0].nse_symbol, 'BHARTIARTL');
    assert.equal(ingested[0].status, 'DISCOVERED');
    assert.equal(fs.existsSync(ingested[0].pdf_path), true);
    assert.ok(fs.readFileSync(ingested[0].pdf_path).subarray(0, 5).equals(Buffer.from('%PDF-')));
  } finally {
    storage.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. NseClient and BseClient parse live-shaped JSON payloads and filter non-transcripts', async () => {
  const tcsTarget = config.watchlist.find((c) => c.nse_symbol === 'TCS');
  const mockHttp = {
    async get(url) {
      if (url.endsWith('nseindia.com/') || url.endsWith('bseindia.com/')) {
        return { status: 200, data: '<html>ok</html>', headers: {} };
      }
      if (url.includes('corporate-announcements')) {
        return {
          status: 200,
          headers: {},
          data: [
            {
              symbol: 'TCS',
              sm_name: 'Tata Consultancy Services Limited',
              desc: 'Analysts/Institutional Investor Meet/Con. Call Updates',
              attchmntText: 'Earnings Call Transcript for Q2 FY27',
              attchmntFile: 'https://nsearchives.nseindia.com/corporate/TCS_Q2FY27_Transcript.pdf',
              an_dt: '14-Oct-2026 16:00:08',
            },
            {
              symbol: 'TCS',
              desc: 'Analysts/Institutional Investor Meet/Con. Call Updates',
              attchmntText: 'Audio Recording Link of Q2 FY27 Earnings Call',
              attchmntFile: 'https://nsearchives.nseindia.com/corporate/TCS_Audio.pdf',
              an_dt: '12-Oct-2026 18:00:00',
            },
          ],
        };
      }
      if (url.includes('AnnSubCategoryGetData')) {
        return {
          status: 200,
          headers: {},
          data: {
            Table: [
              {
                SCRIP_CD: 532540,
                SLONGNAME: 'Tata Consultancy Services Ltd',
                NEWSSUB: 'Announcement under Regulation 30 (LODR)-Earnings Call Transcript',
                HEADLINE: 'Submission of Transcript for quarter ended September 30, 2026',
                ATTACHMENTNAME: 'tcs_bse_q2.pdf',
                NEWS_DT: '2026-10-15T10:20:00.000',
              },
              {
                SCRIP_CD: 532540,
                NEWSSUB: 'Intimation of Schedule of Analyst Meet',
                HEADLINE: 'Schedule of Q2 Earnings Call',
                ATTACHMENTNAME: 'tcs_schedule.pdf',
                NEWS_DT: '2026-10-05T09:00:00.000',
              },
            ],
          },
        };
      }
      return { status: 404, data: 'Not found', headers: {} };
    },
  };

  const session = new ExchangeSession({ httpClient: mockHttp, sleepFn: async () => {} });
  const nseClient = new NseClient(session);
  const bseClient = new BseClient(session);

  const nseFilings = await nseClient.fetchCompanyFilings(tcsTarget);
  const bseFilings = await bseClient.fetchCompanyFilings(tcsTarget);

  assert.equal(nseFilings.length, 1);
  assert.equal(nseFilings[0].nse_symbol, 'TCS');
  assert.equal(nseFilings[0].bse_scrip, '532540');
  assert.equal(nseFilings[0].quarter, 'Q2 FY27');
  assert.equal(nseFilings[0].call_date, '2026-10-14');

  assert.equal(bseFilings.length, 1);
  assert.equal(bseFilings[0].nse_symbol, 'TCS');
  assert.equal(bseFilings[0].bse_scrip, '532540');
  assert.equal(bseFilings[0].quarter, 'Q2 FY27');
  assert.equal(bseFilings[0].call_date, '2026-10-15');
  assert.ok(bseFilings[0].source_url.includes('/AttachLive/tcs_bse_q2.pdf'));
  assert.ok(bseFilings[0].fallback_url.includes('/AttachHis/tcs_bse_q2.pdf'));
});
