const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../config');
const {
  extractTranscriptFromPdf,
  CorruptedPdfError,
  InsufficientTranscriptError,
  normalizeUnicode,
  groupItemsIntoLines,
  orderPageLines,
  cleanRawPages,
  segmentSpeakerTurns,
  formatTaggedTranscript,
} = require('../services/extractor.service');

/**
 * Generate a valid single-page PDF 1.4 byte buffer containing the given text lines
 * so pdfjs-dist parses synthetic link-only intimations end-to-end.
 */
function buildMinimalPdfBuffer(lines) {
  const escapedLines = lines.map((line) =>
    String(line).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
  );

  const streamOps = ['BT', '/F1 11 Tf', '72 700 Td', '16 TL'];
  escapedLines.forEach((line, idx) => {
    if (idx === 0) {
      streamOps.push(`(${line}) Tj`);
    } else {
      streamOps.push(`T* (${line}) Tj`);
    }
  });
  streamOps.push('ET');
  const streamContent = streamOps.join('\n');

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf8')} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }

  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, 'utf8');
}

test('1. Coordinate-aware block sorting keeps two-column Chorus Call pages unjumbled', () => {
  // Simulate raw pdfjs items on a 612x792 two-column page where left and right columns share identical Y coordinates
  const rawItems = [
    // Spanning title at top of page (y = 710)
    { str: 'Chorus Call Conference Transcript', transform: [1, 0, 0, 1, 180, 710], width: 250, height: 12 },
    // Left column (x = 48..278) & Right column (x = 322..552) at same Y baselines!
    { str: 'Moderator: Welcome to Q2 call.', transform: [1, 0, 0, 1, 48, 650], width: 210, height: 10 },
    { str: 'Rohan Sen: What is FY27 margin?', transform: [1, 0, 0, 1, 322, 650], width: 210, height: 10 },

    { str: 'We have with us today the CEO.', transform: [1, 0, 0, 1, 48, 570], width: 210, height: 10 },
    { str: 'Management: Operating margin is', transform: [1, 0, 0, 1, 322, 570], width: 210, height: 10 },

    { str: 'K. Krithivasan: Thank you all.', transform: [1, 0, 0, 1, 48, 490], width: 210, height: 10 },
    { str: 'guided in the 26% to 28% band.', transform: [1, 0, 0, 1, 322, 490], width: 210, height: 10 },

    { str: 'Demand grew 7.4% year-on-year.', transform: [1, 0, 0, 1, 48, 410], width: 210, height: 10 },
    { str: 'Moderator: Thank you very much.', transform: [1, 0, 0, 1, 322, 410], width: 210, height: 10 },

    { str: 'Deal TCV stood at $8.6 billion.', transform: [1, 0, 0, 1, 48, 330], width: 210, height: 10 },
    { str: 'That concludes this conference.', transform: [1, 0, 0, 1, 322, 330], width: 210, height: 10 },
  ];

  const grouped = groupItemsIntoLines(rawItems, 612);
  const ordered = orderPageLines(grouped, 612, 792).map((l) => l.text);

  assert.equal(ordered[0], 'Chorus Call Conference Transcript');
  // Entire left column must precede right column
  const leftEndIdx = ordered.indexOf('Deal TCV stood at $8.6 billion.');
  const rightStartIdx = ordered.indexOf('Rohan Sen: What is FY27 margin?');
  assert.ok(leftEndIdx > 0 && rightStartIdx > leftEndIdx, 'Left column must complete before right column begins');
});

test('2. Strips SEBI cover letters, repeating margin headers/footers, page numbers, and normalizes NFKC ligatures', () => {
  assert.equal(
    normalizeUnicode('Strong \uFB01nancial cash-\n\uFB02ow of ₹1,250 crore in “Q2”'),
    'Strong financial cash-flow of ₹1,250 crore in "Q2"'
  );

  const rawPages = [
    // Page 1: Statutory SEBI Reg 30 cover letter
    {
      pageNumber: 1,
      width: 612,
      height: 792,
      lines: [
        { text: 'To, BSE Limited / National Stock Exchange of India Ltd', x0: 72, x1: 420, y: 700, height: 10 },
        { text: 'Scrip Code: 532540 | Sub: Regulation 30 Intimation', x0: 72, x1: 400, y: 660, height: 10 },
        { text: 'Dear Sir / Madam, Enclosed please find transcript.', x0: 72, x1: 400, y: 620, height: 10 },
      ],
    },
    // Pages 2–4: Transcript pages with repeating header/footer banners & Page X of Y
    ...[2, 3, 4].map((pNum) => ({
      pageNumber: pNum,
      width: 612,
      height: 792,
      lines: [
        { text: 'Tata Consultancy Services Q2 FY27 Earnings Call', x0: 72, x1: 420, y: 760, height: 10 },
        { text: `Moderator: Dialogue content on page ${pNum}.`, x0: 72, x1: 420, y: 620, height: 10 },
        { text: `Page ${pNum} of 4`, x0: 270, x1: 330, y: 35, height: 10 },
        { text: 'Confidential - Chorus Call India', x0: 72, x1: 300, y: 22, height: 10 },
      ],
    })),
  ];

  const cleaned = cleanRawPages(rawPages);
  assert.equal(cleaned.length, 3, 'Page 1 SEBI cover letter should be pruned');
  const fullText = cleaned.flatMap((p) => p.paragraphs).join('\n');
  assert.equal(fullText.includes('Dear Sir'), false);
  assert.equal(fullText.includes('Tata Consultancy Services Q2 FY27 Earnings Call'), false);
  assert.equal(fullText.includes('Confidential - Chorus Call India'), false);
  assert.equal(/Page \d+ of \d+/.test(fullText), false);
  assert.equal(fullText.includes('Moderator: Dialogue content on page 2.'), true);
});

test('3. Segments Moderator, Management, and Analyst turns and ignores metadata colons', () => {
  const sampleText = [
    'CORPORATE PARTICIPANTS',
    'K. Krithivasan - Chief Executive Officer and Managing Director',
    'Samir Seksaria - Chief Financial Officer',
    'Moderator: Ladies and gentlemen, good evening and welcome to the TCS Q2 FY27 Earnings Call.',
    'Note: Certain statements in this call may be forward-looking.',
    'K. Krithivasan: Thank you, Moderator. Our Q2 revenue stood at ₹64,259 crore, up 7.6% YoY.',
    'Samir Seksaria: Operating margin expanded by 40 bps to 24.5% during the quarter.',
    'Moderator: Thank you very much. We will now begin the question-and-answer session. The first question is from Mr. Apurva Prasad from HDFC Securities.',
    'Apurva Prasad: Congrats on the quarter. How do you see BFSI recovery trending in H2?',
    'K. Krithivasan: North America BFSI grew sequentially and deal pipeline remains healthy.',
  ].join('\n');

  const turns = segmentSpeakerTurns(sampleText);
  const rolesBySpeaker = Object.fromEntries(turns.map((t) => [t.speaker, t.role]));

  assert.equal(rolesBySpeaker.Moderator, 'Moderator');
  assert.equal(rolesBySpeaker['K. Krithivasan'], 'Management');
  assert.equal(rolesBySpeaker['Samir Seksaria'], 'Management');
  assert.equal(rolesBySpeaker['Apurva Prasad'], 'Analyst');
  // "Note:" must NOT be treated as a speaker
  assert.equal('Note' in rolesBySpeaker, false);

  const tagged = formatTaggedTranscript(turns);
  assert.ok(tagged.includes('[Moderator]:'));
  assert.ok(tagged.includes('[Management - K. Krithivasan]:'));
  assert.ok(tagged.includes('[Analyst - Apurva Prasad]:'));
});

test('4. Flags <250-word link-only PDFs with embeddedUrl and rejects corrupted PDFs safely', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'finosauras-extractor-test-'));
  try {
    // Missing PDF -> CorruptedPdfError
    await assert.rejects(
      () => extractTranscriptFromPdf(path.join(tmpDir, 'missing.pdf')),
      CorruptedPdfError
    );

    // Non-PDF garbage bytes -> CorruptedPdfError
    const badPath = path.join(tmpDir, 'corrupt.pdf');
    fs.writeFileSync(badPath, '<html>502 Bad Gateway</html>');
    await assert.rejects(() => extractTranscriptFromPdf(badPath), CorruptedPdfError);

    // 1-page (<250 words) link-only announcement PDF -> InsufficientTranscriptError with embeddedUrl
    const linkOnlyPdfPath = path.join(tmpDir, 'maruti_link_notice.pdf');
    const pdfBuf = buildMinimalPdfBuffer([
      'Maruti Suzuki India Limited - Regulation 30 Intimation',
      'Dear Sir / Madam,',
      'Pursuant to Regulation 30 of SEBI LODR Regulations, the transcript of the Q2 FY27 earnings call',
      'has been uploaded on our investor relations website at:',
      'https://www.marutisuzuki.com/corporate/investor-relations/q2-fy27-transcript.pdf',
      'Kindly take the same on record.',
    ]);
    fs.writeFileSync(linkOnlyPdfPath, pdfBuf);

    await assert.rejects(
      async () => {
        await extractTranscriptFromPdf(linkOnlyPdfPath);
      },
      (err) => {
        assert.ok(err instanceof InsufficientTranscriptError);
        assert.ok(err.wordCount > 0 && err.wordCount < 250);
        assert.equal(
          err.embeddedUrl,
          'https://www.marutisuzuki.com/corporate/investor-relations/q2-fy27-transcript.pdf'
        );
        return true;
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. End-to-end extraction on bundled Indian concall PDFs (TCS, HDFCBANK, SUNPHARMA)', async () => {
  const sampleFiles = ['tcs_q2_fy27.pdf', 'hdfcbank_q2_fy27.pdf', 'sunpharma_q2_fy27.pdf'];

  for (const filename of sampleFiles) {
    const pdfPath = path.join(config.samplesDir, filename);
    assert.equal(fs.existsSync(pdfPath), true, `Missing sample PDF: ${pdfPath}`);

    const result = await extractTranscriptFromPdf(pdfPath);
    assert.ok(result.numPages >= 5, `${filename}: expected >=5 pages, got ${result.numPages}`);
    assert.ok(result.wordCount >= 1500, `${filename}: expected >=1500 words, got ${result.wordCount}`);
    assert.equal(/[\uFB01\uFB02]/.test(result.cleanedText), false, `${filename}: ligatures must be normalized`);
    assert.ok(result.speakerTurns.length >= 5, `${filename}: expected >=5 speaker turns, got ${result.speakerTurns.length}`);

    const roles = new Set(result.speakerTurns.map((t) => t.role));
    assert.ok(roles.has('Moderator'), `${filename}: expected Moderator role`);
    assert.ok(roles.has('Management'), `${filename}: expected Management role`);
    assert.ok(roles.has('Analyst'), `${filename}: expected Analyst role`);
  }
});
