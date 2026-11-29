const fs = require('fs');
const { extractQuarterLabel } = require('./watcher.service');

const DEFAULT_MARGIN_RATIO = 0.105;
const DEFAULT_MIN_WORDS = 250;
const LINE_Y_TOLERANCE = 4.0;
const MAX_INLINE_WORD_GAP = 36.0;
const GUTTER_CROSS_GAP = 18.0;

const PAGE_NUMBER_RE =
  /^(?:page\s+\d+\s*(?:of|\/)\s*\d+|page\s+\d+|-\s*\d{1,3}\s*-|\d{1,3}|external\s+document.*\d*)$/i;

const EXCHANGE_COVER_EXCHANGES_RE =
  /(?:bse\s+limited|national\s+stock\s+exchange|to\s+all\s+stock\s+exchanges|scrip\s+code)/i;

const EXCHANGE_COVER_SALUTATION_RE =
  /(?:dear\s+sir|dear\s+madam|\bsub\s*:|\bsubject\s*:|regulation\s+30)/i;

const TRANSCRIPT_START_CUE_RE =
  /(?:moderator\s*:|operator\s*:|ladies\s+and\s+gentlemen|corporate\s+participants)/i;

const SAFE_HARBOR_BOILERPLATE_RE =
  /^certain\s+(?:statements|definitions)\s+in\s+this\s+(?:release|document|call|transcript)\b/i;

const COLON_SPEAKER_RE = /^([A-Z][A-Za-z0-9 .,'()&/\-]{1,65}?):\s*(.*)$/;

const EXEC_TITLE_RE =
  /\b(?:chief\s+executive|chief\s+financial|chief\s+operating|managing\s+director|executive\s+director|whole[- ]time\s+director|ceo|cfo|coo|cto|president|vice\s+president|head\s+of\s+investor|investor\s+relations|company\s+secretary|group\s+cfo|joint\s+md)\b/i;

const HONORIFIC_PREFIX_RE = /^(?:mr|ms|mrs|dr|shri|smt)\.?\s+/i;

const QA_OPENING_CUE_RE =
  /(?:begin\s+the\s+(?:q&a|question[- ]and[- ]answer)|open\s+the\s+floor\s+for\s+questions|first\s+question\s+(?:is|comes)\s+from|we\s+will\s+now\s+take\s+questions)/i;

const ANALYST_HANDOFF_RE =
  /(?:question\s+(?:is|comes)\s+from|next\s+question\s+(?:is\s+)?from|take\s+(?:our|the)\s+(?:first|next)\s+question\s+from)\s+(?:(?:mr|ms|mrs|dr)\.?\s+)?([A-Z][A-Za-z.']+(?:\s+[A-Z][A-Za-z.']+){0,2})/gi;

const URL_TEXT_RE = /https?:\/\/[^\s<>"')]+/i;

const MODERATOR_LABELS = new Set(['moderator', 'operator', 'coordinator', 'host']);

const NON_SPEAKER_HEADINGS = new Set([
  'note',
  'notes',
  'disclaimer',
  'safe harbor',
  'subject',
  'sub',
  'ref',
  'date',
  'time',
  'venue',
  'website',
  'email',
  'e-mail',
  'cin',
  'tel',
  'fax',
  'address',
  'regd. office',
  'registered office',
  'corporate participants',
  'company participants',
  'other participants',
  'conference call participants',
  'management participants',
  'participants',
  'analysts',
  'guidance',
  'revenue',
  'summary',
  'http',
  'https',
]);

const DISALLOWED_SPEAKER_TOKENS = new Set([
  'the',
  'for',
  'with',
  'from',
  'that',
  'this',
  'have',
  'will',
  'are',
  'was',
  'were',
  'our',
  'your',
]);

let pdfjsPromise = null;

async function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  }
  return pdfjsPromise;
}

class ExtractionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ExtractionError';
  }
}

class CorruptedPdfError extends ExtractionError {
  constructor(message) {
    super(message);
    this.name = 'CorruptedPdfError';
  }
}

class InsufficientTranscriptError extends ExtractionError {
  constructor(message, embeddedUrl = null, wordCount = 0) {
    super(message);
    this.name = 'InsufficientTranscriptError';
    this.embeddedUrl = embeddedUrl;
    this.wordCount = wordCount;
  }
}

function normalizeUnicode(text = '') {
  if (!text) return '';
  return String(text)
    .normalize('NFKC')
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u00A0/g, ' ')
    .replace(/[\u200B\uFEFF]/g, '')
    .replace(/([A-Za-z])-\s*\n\s*([A-Za-z])/g, '$1-$2')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function canonicalMarginKey(line) {
  return normalizeUnicode(line)
    .toLowerCase()
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

function isInVerticalMargin(lineObj, pageHeight, marginRatio = DEFAULT_MARGIN_RATIO) {
  if (!pageHeight || pageHeight <= 0) return false;
  const bottomLimit = pageHeight * marginRatio;
  const topLimit = pageHeight * (1 - marginRatio);
  const topEdge = lineObj.y + (lineObj.height || 0);
  return lineObj.y <= bottomLimit || lineObj.y >= topLimit || topEdge >= topLimit + 4;
}

/**
 * Group raw pdfjs text items on the same horizontal baseline into line segments,
 * splitting across wide column gutters so two-column layouts stay separated.
 */
function groupItemsIntoLines(items, pageWidth = 612) {
  const validItems = [];
  for (const item of items || []) {
    if (!item || typeof item.str !== 'string') continue;
    const rawStr = item.str;
    if (!rawStr.trim()) continue;
    const tx = Array.isArray(item.transform) ? Number(item.transform[4]) || 0 : Number(item.x) || 0;
    const ty = Array.isArray(item.transform) ? Number(item.transform[5]) || 0 : Number(item.y) || 0;
    const width =
      typeof item.width === 'number' && item.width > 0
        ? item.width
        : Math.max(rawStr.trim().length * 4.8, 4);
    const height =
      typeof item.height === 'number' && item.height > 0
        ? item.height
        : Array.isArray(item.transform)
          ? Math.abs(Number(item.transform[3])) || 10
          : 10;

    validItems.push({
      str: rawStr,
      x0: tx,
      x1: tx + width,
      y: ty,
      height,
    });
  }

  // Initial pass: top-to-bottom (descending Y), left-to-right (ascending X)
  validItems.sort((a, b) => {
    if (Math.abs(a.y - b.y) <= LINE_Y_TOLERANCE) {
      return a.x0 - b.x0;
    }
    return b.y - a.y;
  });

  const midX = pageWidth > 0 ? pageWidth * 0.5 : 306;
  const lines = [];

  for (const item of validItems) {
    const prev = lines.length > 0 ? lines[lines.length - 1] : null;
    if (!prev) {
      lines.push({
        text: item.str.trim(),
        x0: item.x0,
        x1: item.x1,
        y: item.y,
        height: item.height,
      });
      continue;
    }

    const sameBaseline = Math.abs(item.y - prev.y) <= LINE_Y_TOLERANCE;
    const gap = item.x0 - prev.x1;
    const crossesCenterGutter =
      prev.x1 <= midX * 1.04 && item.x0 >= midX * 0.96 && gap > GUTTER_CROSS_GAP;

    if (sameBaseline && gap <= MAX_INLINE_WORD_GAP && !crossesCenterGutter) {
      const needsSpace =
        gap > 1.2 &&
        !prev.text.endsWith(' ') &&
        !prev.text.endsWith('-') &&
        !/^[,.;:?!)]/.test(item.str.trim());
      prev.text = `${prev.text}${needsSpace ? ' ' : ''}${item.str.trim()}`;
      prev.x1 = Math.max(prev.x1, item.x1);
      prev.height = Math.max(prev.height, item.height);
    } else {
      lines.push({
        text: item.str.trim(),
        x0: item.x0,
        x1: item.x1,
        y: item.y,
        height: item.height,
      });
    }
  }

  return lines
    .map((line) => ({ ...line, text: normalizeUnicode(line.text) }))
    .filter((line) => line.text.length > 0);
}

function compareTopDownLeftRight(a, b) {
  if (Math.abs(a.y - b.y) <= LINE_Y_TOLERANCE) {
    return a.x0 - b.x0;
  }
  return b.y - a.y;
}

/**
 * Sort page lines in reading order:
 * - Single-column: descending Y, ascending X.
 * - Two-column (e.g. Chorus Call): top spanning -> full left column -> full right column -> bottom spanning.
 */
function orderPageLines(lines, pageWidth = 612, pageHeight = 792) {
  const nonEmpty = (lines || []).filter((l) => l && l.text && l.text.trim());
  if (nonEmpty.length <= 1 || pageWidth <= 0 || pageHeight <= 0) {
    return [...nonEmpty].sort(compareTopDownLeftRight);
  }

  const midX = pageWidth * 0.5;
  const leftCol = [];
  const rightCol = [];
  const spanning = [];

  for (const line of nonEmpty) {
    if (line.x1 <= midX * 1.04) {
      leftCol.push(line);
    } else if (line.x0 >= midX * 0.96) {
      rightCol.push(line);
    } else {
      spanning.push(line);
    }
  }

  if (
    leftCol.length >= 4 &&
    rightCol.length >= 4 &&
    spanning.length <= Math.max(2, Math.floor(nonEmpty.length / 6))
  ) {
    const leftYs = leftCol.map((l) => l.y);
    const rightYs = rightCol.map((l) => l.y);
    const leftSpan = Math.max(...leftYs) - Math.min(...leftYs);
    const rightSpan = Math.max(...rightYs) - Math.min(...rightYs);

    if (leftSpan > pageHeight * 0.3 && rightSpan > pageHeight * 0.3) {
      // In PDF user space, y increases upward: top 25% of page has y >= pageHeight * 0.75
      const topSpanning = spanning
        .filter((l) => l.y >= pageHeight * 0.75)
        .sort(compareTopDownLeftRight);
      const bottomSpanning = spanning
        .filter((l) => l.y < pageHeight * 0.75)
        .sort(compareTopDownLeftRight);

      return [
        ...topSpanning,
        ...leftCol.sort(compareTopDownLeftRight),
        ...rightCol.sort(compareTopDownLeftRight),
        ...bottomSpanning,
      ];
    }
  }

  return [...nonEmpty].sort(compareTopDownLeftRight);
}

function isExchangeCoverPage(page, totalPages) {
  if (totalPages < 3 || page.pageNumber > 2) {
    return false;
  }
  const rawText = page.lines.map((l) => l.text).join('\n');
  if (TRANSCRIPT_START_CUE_RE.test(rawText)) {
    return false;
  }
  return EXCHANGE_COVER_EXCHANGES_RE.test(rawText) && EXCHANGE_COVER_SALUTATION_RE.test(rawText);
}

function detectRepeatingMarginKeys(pages, { minPages = 3, marginRatio = DEFAULT_MARGIN_RATIO } = {}) {
  const counts = new Map();
  const threshold = Math.min(minPages, Math.max(2, Math.floor(pages.length / 2)));

  for (const page of pages) {
    const seenOnPage = new Set();
    for (const line of page.lines) {
      if (!isInVerticalMargin(line, page.height, marginRatio)) continue;
      if (line.text.length >= 3) {
        seenOnPage.add(canonicalMarginKey(line.text));
      }
    }
    for (const key of seenOnPage) {
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }

  const repeating = new Set();
  for (const [key, count] of counts.entries()) {
    if (count >= threshold) {
      repeating.add(key);
    }
  }
  return repeating;
}

function cleanPersonName(rawName = '') {
  const withoutTitle = String(rawName)
    .split(/\s+-\s+|\s*,\s*/)[0]
    .replace(HONORIFIC_PREFIX_RE, '')
    .replace(/^[\s:,\-|]+|[\s:,\-|]+$/g, '')
    .replace(/\s+/g, ' ');
  return withoutTitle.trim();
}

function isValidSpeakerHeader(candidate = '') {
  const stripped = String(candidate || '').trim();
  if (!stripped) return false;

  const basePart = stripped.split(/\s+-\s+/)[0].trim();
  const lower = basePart.toLowerCase();

  if (
    MODERATOR_LABELS.has(lower) ||
    lower === 'management' ||
    lower === 'analyst' ||
    lower === 'unidentified analyst'
  ) {
    return true;
  }
  if (NON_SPEAKER_HEADINGS.has(lower) || NON_SPEAKER_HEADINGS.has(stripped.toLowerCase())) {
    return false;
  }
  if (/\d/.test(basePart)) {
    return false;
  }

  const words = basePart.replace(HONORIFIC_PREFIX_RE, '').split(/\s+/).filter(Boolean);
  if (words.length < 1 || words.length > 5) {
    return false;
  }
  if (!/^[A-Z]/.test(basePart)) {
    return false;
  }
  if (words.some((w) => DISALLOWED_SPEAKER_TOKENS.has(w.toLowerCase()))) {
    return false;
  }

  return /^[A-Z][A-Za-z .,'()&/\-]+$/.test(stripped);
}

function isColonlessNameLine(line = '') {
  if (!line || /[.,;?!:0-9]/.test(line)) return false;
  const words = line.trim().split(/\s+/);
  return words.length >= 2 && words.length <= 4 && words.every((w) => /^[A-Z]/.test(w));
}

function isStandaloneSpeakerBoundary(lineText = '') {
  const match = COLON_SPEAKER_RE.exec(lineText);
  if (match && isValidSpeakerHeader(match[1])) return true;
  if (EXEC_TITLE_RE.test(lineText) && lineText.length < 90) return true;
  return isColonlessNameLine(lineText);
}

function cleanRawPages(rawPages, { marginRatio = DEFAULT_MARGIN_RATIO } = {}) {
  const totalPages = rawPages.length;
  const contentPages = rawPages.filter((p) => !isExchangeCoverPage(p, totalPages));
  const pagesToProcess = contentPages.length > 0 ? contentPages : rawPages;
  const repeatingKeys =
    pagesToProcess.length >= 2
      ? detectRepeatingMarginKeys(pagesToProcess, { marginRatio })
      : new Set();

  const cleanedPages = [];

  for (const page of pagesToProcess) {
    const bodyCandidates = [];
    for (const line of page.lines) {
      const text = normalizeUnicode(line.text);
      if (!text) continue;
      if (PAGE_NUMBER_RE.test(text)) continue;

      const inMargin = isInVerticalMargin(line, page.height, marginRatio);
      if (inMargin) {
        if (repeatingKeys.has(canonicalMarginKey(text))) continue;
        // Single-page or non-repeating header/footer metadata lines in top/bottom 6% margin
        const extremeMargin = isInVerticalMargin(line, page.height, 0.06);
        if (extremeMargin && !isStandaloneSpeakerBoundary(text) && text.split(/\s+/).length <= 12) {
          continue;
        }
      }
      bodyCandidates.push({ ...line, text });
    }

    const orderedLines = orderPageLines(bodyCandidates, page.width, page.height);
    const paragraphs = [];
    let currentChunk = [];
    let prevLine = null;

    const flushChunk = () => {
      if (currentChunk.length === 0) return;
      const merged = currentChunk
        .join(' ')
        .replace(/([A-Za-z])-\s+([a-z])/g, '$1$2')
        .replace(/\s+/g, ' ')
        .trim();
      currentChunk = [];

      if (!merged) return;
      if (
        page.pageNumber <= 3 &&
        SAFE_HARBOR_BOILERPLATE_RE.test(merged) &&
        !/\d/.test(merged)
      ) {
        return;
      }
      paragraphs.push(merged);
    };

    for (const line of orderedLines) {
      const startsSpeaker = isStandaloneSpeakerBoundary(line.text);
      const largeVerticalJump =
        prevLine !== null &&
        (Math.abs(prevLine.y - line.y) > Math.max((prevLine.height || 10) * 1.85, 19) ||
          Math.abs(prevLine.x0 - line.x0) > page.width * 0.35);

      if (startsSpeaker || largeVerticalJump) {
        flushChunk();
      } else if (
        currentChunk.length === 1 &&
        (currentChunk[0].endsWith(':') || isColonlessNameLine(currentChunk[0]))
      ) {
        flushChunk();
      }

      currentChunk.push(line.text);
      prevLine = line;
    }
    flushChunk();

    if (paragraphs.length > 0) {
      cleanedPages.push({ pageNumber: page.pageNumber, paragraphs });
    }
  }

  return cleanedPages;
}

function extractManagementRoster(cleanedPages) {
  const discovered = [];
  const seen = new Set();

  const addPerson = (rawCandidate) => {
    const person = cleanPersonName(rawCandidate);
    if (!person) return;
    const words = person.split(/\s+/);
    if (words.length >= 1 && words.length <= 4 && isValidSpeakerHeader(person)) {
      const key = person.toLowerCase();
      if (!seen.has(key) && !MODERATOR_LABELS.has(key) && key !== 'management' && key !== 'analyst') {
        seen.add(key);
        discovered.push(person);
      }
    }
  };

  const frontPages = cleanedPages.slice(0, 4);
  for (let pIdx = 0; pIdx < frontPages.length; pIdx += 1) {
    const { paragraphs } = frontPages[pIdx];
    let inCorpRoster = false;

    for (let i = 0; i < paragraphs.length; i += 1) {
      const para = paragraphs[i];
      const upper = para.toUpperCase();

      if (upper.includes('CORPORATE PARTICIPANTS') || upper.startsWith('MANAGEMENT')) {
        inCorpRoster = true;
      }
      if (
        upper.includes('OTHER PARTICIPANTS') ||
        upper.includes('CONFERENCE CALL PARTICIPANTS') ||
        upper.startsWith('MODERATOR:')
      ) {
        inCorpRoster = false;
      }

      for (const piece of para.split(/[\n;•]/)) {
        if (EXEC_TITLE_RE.test(piece)) {
          const namePart = piece.split(/[-–,|]/)[0];
          addPerson(namePart);
        }
      }

      if (inCorpRoster && i + 1 < paragraphs.length && EXEC_TITLE_RE.test(paragraphs[i + 1])) {
        addPerson(para);
      }

      if (pIdx <= 2) {
        const welcomeRe =
          /(?:mr|ms|mrs|dr|shri)\.?\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2})\s*,\s*(?:executive|managing|chief|group|head|president|director|cfo|ceo)/gi;
        let match;
        while ((match = welcomeRe.exec(para)) !== null) {
          addPerson(match[1]);
        }
      }
    }
  }

  return discovered;
}

function matchesNameSet(speaker, knownSet) {
  const norm = cleanPersonName(speaker).toLowerCase();
  if (!norm) return false;
  if (knownSet.has(norm)) return true;

  const parts = norm.split(/\s+/);
  if (parts.length >= 2) {
    for (const known of knownSet) {
      const knownParts = known.split(/\s+/);
      if (
        knownParts.length >= 2 &&
        parts[parts.length - 1] === knownParts[knownParts.length - 1] &&
        parts[0][0] === knownParts[0][0]
      ) {
        return true;
      }
    }
  }
  return false;
}

function isColonlessSpeakerTurnHeader(para, knownMgmt, recentAnalysts) {
  const stripped = para.trim();
  if (stripped.includes(':') || /[.?!]$/.test(stripped)) return false;
  if (!isValidSpeakerHeader(stripped)) return false;
  const lower = stripped.toLowerCase();
  if (MODERATOR_LABELS.has(lower)) return true;
  return matchesNameSet(stripped, knownMgmt) || matchesNameSet(stripped, recentAnalysts);
}

function segmentSpeakerTurnsFromPages(cleanedPages, managementRoster = []) {
  const knownMgmt = new Set(managementRoster.map((name) => cleanPersonName(name).toLowerCase()));
  const recentAnalysts = new Set();
  let qaStarted = false;

  const turns = [];
  let currentSpeaker = null;
  let currentRole = 'Management';
  let currentStartPage = 1;
  let buffer = [];

  const recordHandoffsAndCues = (text) => {
    if (!text) return;
    if (QA_OPENING_CUE_RE.test(text)) {
      qaStarted = true;
    }
    ANALYST_HANDOFF_RE.lastIndex = 0;
    let handoff;
    while ((handoff = ANALYST_HANDOFF_RE.exec(text)) !== null) {
      const analystName = cleanPersonName(handoff[1]).toLowerCase();
      if (analystName) recentAnalysts.add(analystName);
    }
  };

  const resolveRole = (rawLabel) => {
    const rawLower = String(rawLabel || '').toLowerCase();
    const cleanedLower = cleanPersonName(rawLabel).toLowerCase();

    if (MODERATOR_LABELS.has(cleanedLower) || MODERATOR_LABELS.has(rawLower)) {
      return 'Moderator';
    }
    if (
      cleanedLower === 'management' ||
      EXEC_TITLE_RE.test(rawLabel) ||
      matchesNameSet(rawLabel, knownMgmt)
    ) {
      if (cleanedLower && cleanedLower !== 'management') knownMgmt.add(cleanedLower);
      return 'Management';
    }
    if (
      cleanedLower === 'analyst' ||
      cleanedLower === 'unidentified analyst' ||
      cleanedLower === 'question' ||
      matchesNameSet(rawLabel, recentAnalysts)
    ) {
      return 'Analyst';
    }
    if (!qaStarted) {
      if (cleanedLower) knownMgmt.add(cleanedLower);
      return 'Management';
    }
    return 'Analyst';
  };

  const flush = () => {
    if (buffer.length === 0) return;
    const text = buffer.join('\n').trim();
    buffer = [];
    if (!text) return;
    turns.push({
      speaker: currentSpeaker || 'Transcript',
      role: currentSpeaker ? currentRole : 'Management',
      text,
      startPage: currentStartPage,
    });
  };

  for (const { pageNumber, paragraphs } of cleanedPages) {
    for (const para of paragraphs) {
      const colonMatch = COLON_SPEAKER_RE.exec(para);
      let rawSpeakerHeader = null;
      let displaySpeaker = null;
      let remainder = '';

      if (colonMatch && isValidSpeakerHeader(colonMatch[1])) {
        rawSpeakerHeader = colonMatch[1].trim();
        displaySpeaker = cleanPersonName(rawSpeakerHeader) || rawSpeakerHeader;
        remainder = colonMatch[2].trim();
      } else if (isColonlessSpeakerTurnHeader(para, knownMgmt, recentAnalysts)) {
        rawSpeakerHeader = para.trim();
        displaySpeaker = cleanPersonName(rawSpeakerHeader) || rawSpeakerHeader;
      }

      if (displaySpeaker !== null) {
        flush();
        currentSpeaker = displaySpeaker;
        currentRole = resolveRole(rawSpeakerHeader);
        currentStartPage = pageNumber;
        if (remainder) {
          buffer.push(remainder);
          recordHandoffsAndCues(remainder);
        }
        continue;
      }

      if (buffer.length === 0 && currentSpeaker === null) {
        currentStartPage = pageNumber;
      }
      buffer.push(para);
      recordHandoffsAndCues(para);
    }
  }

  flush();
  return turns;
}

function segmentSpeakerTurns(text, managementRoster = []) {
  const paragraphs = String(text || '')
    .split(/\n+/)
    .map((line) => normalizeUnicode(line))
    .filter(Boolean);

  if (paragraphs.length === 0) return [];
  const syntheticPages = [{ pageNumber: 1, paragraphs }];
  const discovered =
    managementRoster.length > 0 ? managementRoster : extractManagementRoster(syntheticPages);
  return segmentSpeakerTurnsFromPages(syntheticPages, discovered);
}

function formatTaggedTranscript(speakerTurns) {
  const blocks = [];
  for (const turn of speakerTurns || []) {
    if (!turn || !turn.text) continue;
    if (turn.speaker === 'Transcript') {
      blocks.push(turn.text);
    } else if (turn.speaker.toLowerCase() === turn.role.toLowerCase()) {
      blocks.push(`[${turn.role}]: ${turn.text}`);
    } else {
      blocks.push(`[${turn.role} - ${turn.speaker}]: ${turn.text}`);
    }
  }
  return blocks.join('\n\n');
}

/**
 * Extract clean, coordinate-sorted text and speaker turns from a concall PDF.
 * Handles single-column and two-column layouts, strips cover letters and repeating margins,
 * segments speakers into Moderator/Management/Analyst, and flags link-only notices.
 */
async function extractTranscriptFromPdf(
  pdfPath,
  { minWords = DEFAULT_MIN_WORDS, marginRatio = DEFAULT_MARGIN_RATIO } = {}
) {
  if (!pdfPath || !fs.existsSync(pdfPath)) {
    throw new CorruptedPdfError(`PDF file does not exist: ${pdfPath}`);
  }

  let rawBuffer;
  try {
    rawBuffer = fs.readFileSync(pdfPath);
  } catch (err) {
    throw new CorruptedPdfError(`Unable to read PDF file ${pdfPath}: ${err.message}`);
  }

  if (!rawBuffer || rawBuffer.length < 5 || !rawBuffer.subarray(0, 32).includes(Buffer.from('%PDF-'))) {
    throw new CorruptedPdfError(`Invalid or corrupted PDF header: ${pdfPath}`);
  }

  const pdfjsLib = await loadPdfjs();
  const verbosity =
    pdfjsLib.VerbosityLevel && typeof pdfjsLib.VerbosityLevel.ERRORS === 'number'
      ? pdfjsLib.VerbosityLevel.ERRORS
      : 0;

  let doc;
  try {
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(rawBuffer),
      useSystemFonts: true,
      disableFontFace: true,
      isEvalSupported: false,
      verbosity,
    });
    doc = await loadingTask.promise;
  } catch (err) {
    throw new CorruptedPdfError(`Malformed or encrypted PDF (${pdfPath}): ${err.message}`);
  }

  const rawPages = [];
  const allAnnotationUrls = [];

  try {
    const numPages = doc.numPages;
    if (!numPages || numPages <= 0) {
      throw new CorruptedPdfError(`Zero-page PDF: ${pdfPath}`);
    }

    for (let pageNum = 1; pageNum <= numPages; pageNum += 1) {
      const page = await doc.getPage(pageNum);
      const viewport = page.getViewport({ scale: 1.0 });
      const textContent = await page.getTextContent();
      const lines = groupItemsIntoLines(textContent.items || [], viewport.width);

      try {
        const annotations = await page.getAnnotations();
        for (const ann of annotations || []) {
          if (ann && typeof ann.url === 'string' && ann.url.trim()) {
            allAnnotationUrls.push(ann.url.trim());
          }
        }
      } catch (_annErr) {
        // Ignore non-fatal annotation parsing errors
      }

      rawPages.push({
        pageNumber: pageNum,
        width: viewport.width,
        height: viewport.height,
        lines,
      });
    }
  } finally {
    if (doc && typeof doc.destroy === 'function') {
      await doc.destroy();
    }
  }

  const openingRawText = rawPages
    .slice(0, 3)
    .flatMap((p) => p.lines.map((l) => l.text))
    .join('\n');
  const detectedQuarter = extractQuarterLabel(openingRawText);

  const cleanedPages = cleanRawPages(rawPages, { marginRatio });
  const cleanedText = cleanedPages
    .flatMap((p) => p.paragraphs)
    .join('\n\n')
    .trim();

  const wordCount = cleanedText ? cleanedText.split(/\s+/).filter(Boolean).length : 0;

  if (wordCount < minWords) {
    const fullFallbackText = rawPages.flatMap((p) => p.lines.map((l) => l.text)).join(' ');
    const textUrlMatch = URL_TEXT_RE.exec(cleanedText) || URL_TEXT_RE.exec(fullFallbackText);
    const embeddedUrl =
      allAnnotationUrls[0] ||
      (textUrlMatch ? textUrlMatch[0].replace(/[.,;)]+$/, '') : null);

    throw new InsufficientTranscriptError(
      `Document has only ${wordCount} words (below ${minWords}-word minimum). Likely a link-only announcement or cover notice.`,
      embeddedUrl,
      wordCount
    );
  }

  const managementRoster = extractManagementRoster(cleanedPages);
  const speakerTurns = segmentSpeakerTurnsFromPages(cleanedPages, managementRoster);
  const taggedText = formatTaggedTranscript(speakerTurns);

  return {
    numPages: rawPages.length,
    wordCount,
    detectedQuarter,
    managementRoster,
    cleanedText,
    taggedText,
    speakerTurns,
  };
}

module.exports = {
  extractTranscriptFromPdf,
  ExtractionError,
  CorruptedPdfError,
  InsufficientTranscriptError,
  normalizeUnicode,
  groupItemsIntoLines,
  orderPageLines,
  cleanRawPages,
  extractManagementRoster,
  segmentSpeakerTurns,
  formatTaggedTranscript,
};
