const { getSetting, setSetting } = require('./db_auth');
const { extractPdfText } = require('./pdf_text');

/**
 * Mail training knowledge: the user's own brief/prompt plus text extracted
 * from PDFs uploaded to Cloud Storage.
 *
 * Saved in SQLite (app_settings keys "mail_brief" / "pdf_knowledge") and
 * injected into every AI mail prompt (cold mail, compose and replies) as
 * retrieval grounding - the model is not retrained, it receives the brief
 * and the most relevant PDF excerpts with each request.
 */

const BRIEF_KEY = 'mail_brief';
const PDF_KEY = 'pdf_knowledge';

const MAX_BRIEF_CHARS = 4000;
const MAX_TEXT_PER_FILE = 25000;
const CHUNK_SIZE = 1100;

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'our', 'your', 'are', 'you', 'this', 'that',
  'from', 'have', 'has', 'was', 'were', 'will', 'can', 'shall', 'into',
  'please', 'kindly', 'sir', 'madam', 'dear', 'team', 'company', 'mail',
  'email', 'regards', 'name', 'person', 'plant', 'engineering',
]);

let _brief = null;
let _pdfKnowledge = null;
let _loaded = false;

/** Load once on demand (serverless cold starts may skip startup loading). */
async function ensureTrainingLoaded() {
  if (_loaded) return getTrainingStatus();
  return loadTraining();
}

async function loadTraining() {
  try {
    const [brief, pdfs] = await Promise.all([getSetting(BRIEF_KEY), getSetting(PDF_KEY)]);
    _brief = brief ? (typeof brief === 'string' ? JSON.parse(brief) : brief) : null;
    _pdfKnowledge = pdfs ? (typeof pdfs === 'string' ? JSON.parse(pdfs) : pdfs) : null;
  } catch (err) {
    console.warn('loadTraining failed:', err.message);
    _brief = null;
    _pdfKnowledge = null;
  }
  _loaded = true;
  return getTrainingStatus();
}

function getPdfFiles() {
  return (_pdfKnowledge && Array.isArray(_pdfKnowledge.files) && _pdfKnowledge.files) || [];
}

function getTrainingStatus() {
  const files = getPdfFiles().map((f) => ({
    fileId: f.fileId,
    name: f.name,
    chars: Number(f.chars) || 0,
    status: f.status || 'pending',
    trainedAt: f.trainedAt || null,
  }));
  const brief = _brief || {};
  return {
    brief: String(brief.brief || ''),
    briefUpdatedAt: brief.updatedAt || null,
    pdfCount: files.length,
    trainedCount: files.filter((f) => f.status === 'trained').length,
    noTextCount: files.filter((f) => f.status === 'no_text').length,
    totalChars: files.reduce((sum, f) => sum + f.chars, 0),
    files,
  };
}

async function saveBrief(briefInput, updatedBy = '') {
  await ensureTrainingLoaded();
  const brief = String(briefInput || '').trim().slice(0, MAX_BRIEF_CHARS);
  const record = { brief, updatedAt: new Date().toISOString(), updatedBy: String(updatedBy || '') };
  const ok = await setSetting(BRIEF_KEY, record);
  if (!ok) return { success: false, message: 'Could not save the brief to the database.' };
  _brief = record;
  return { success: true, message: 'Brief saved. AI will follow it for every new draft.', status: getTrainingStatus() };
}

function upsertPdfEntry(entry) {
  const files = getPdfFiles().filter((f) => Number(f.fileId) !== Number(entry.fileId));
  files.push(entry);
  _pdfKnowledge = { updatedAt: new Date().toISOString(), files };
}

async function persistPdfKnowledge() {
  return setSetting(PDF_KEY, _pdfKnowledge || { files: [] });
}

/** Extract text from one uploaded PDF buffer and store it as training data. */
async function trainPdf(fileId, name, buffer) {
  await ensureTrainingLoaded();
  let text = '';
  try {
    text = extractPdfText(buffer, MAX_TEXT_PER_FILE);
  } catch (err) {
    console.warn(`PDF training extraction failed for ${name}:`, err.message);
  }
  const entry = {
    fileId: Number(fileId),
    name: String(name || 'document.pdf'),
    chars: text.length,
    status: text.trim() ? 'trained' : 'no_text',
    trainedAt: new Date().toISOString(),
    text,
  };
  upsertPdfEntry(entry);
  await persistPdfKnowledge();
  return { fileId: entry.fileId, name: entry.name, chars: entry.chars, status: entry.status };
}

async function removePdfTraining(fileId) {
  await ensureTrainingLoaded();
  const files = getPdfFiles().filter((f) => Number(f.fileId) !== Number(fileId));
  if (files.length === getPdfFiles().length) return;
  _pdfKnowledge = { updatedAt: new Date().toISOString(), files };
  await persistPdfKnowledge();
}

function tokenize(text) {
  const tokens = String(text || '').toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) || [];
  return tokens.filter((t) => !STOP_WORDS.has(t));
}

function chunkText(text) {
  const clean = String(text || '').replace(/\r\n?/g, '\n');
  const paragraphs = clean.split(/\n{2,}|\n/).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const chunks = [];
  let current = '';

  const flush = () => {
    if (current) chunks.push(current);
    current = '';
  };
  const append = (piece) => {
    if (!piece) return;
    if (!current) current = piece;
    else if (current.length + piece.length + 1 <= CHUNK_SIZE) current = `${current} ${piece}`;
    else {
      chunks.push(current);
      current = piece;
    }
  };

  for (const paragraph of paragraphs) {
    if (paragraph.length <= CHUNK_SIZE) {
      append(paragraph);
      continue;
    }
    // Long paragraph: split into sentence-sized pieces, hard-slicing any
    // single piece that is still longer than a chunk.
    const sentences = paragraph.match(/[^.!?]+[.!?]*/g) || [paragraph];
    for (const sentence of sentences) {
      const piece = sentence.trim();
      if (!piece) continue;
      if (piece.length <= CHUNK_SIZE) {
        append(piece);
      } else {
        flush();
        for (let i = 0; i < piece.length; i += CHUNK_SIZE) {
          chunks.push(piece.slice(i, i + CHUNK_SIZE));
        }
      }
    }
  }
  flush();
  return chunks;
}

/**
 * Pick the most relevant PDF chunks for a query (lead demand / incoming mail).
 * Falls back to the first chunk of every file when nothing matches.
 */
function selectRelevantChunks(query, maxChars = 4000) {
  const files = getPdfFiles().filter((f) => f.text && f.status === 'trained');
  if (!files.length) return '';

  const keywords = [...new Set(tokenize(query))];
  const allChunks = [];
  for (const file of files) {
    chunkText(file.text).forEach((text, index) => {
      let score = 0;
      if (keywords.length) {
        const lower = text.toLowerCase();
        for (const keyword of keywords) {
          let pos = lower.indexOf(keyword);
          while (pos !== -1) {
            score += 1;
            pos = lower.indexOf(keyword, pos + keyword.length);
          }
        }
      }
      allChunks.push({ file, text, index, score });
    });
  }
  if (!allChunks.length) return '';

  const picked = [];
  let used = 0;
  const headerFor = (file) => `[From PDF: ${file.name}]\n`;

  if (keywords.length && allChunks.some((c) => c.score > 0)) {
    const ranked = allChunks
      .filter((c) => c.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index);
    for (const chunk of ranked) {
      const block = `${headerFor(chunk.file)}${chunk.text}`;
      if (used + block.length > maxChars) continue;
      picked.push(block);
      used += block.length;
      if (used >= maxChars) break;
    }
  } else {
    // No keyword match: one leading chunk per file so every PDF is represented.
    const seenFiles = new Set();
    for (const chunk of allChunks) {
      if (seenFiles.has(chunk.file.fileId) || chunk.index !== 0) continue;
      seenFiles.add(chunk.file.fileId);
      const block = `${headerFor(chunk.file)}${chunk.text}`;
      if (used + block.length > maxChars) continue;
      picked.push(block);
      used += block.length;
      if (used >= maxChars) break;
    }
  }

  const joined = picked.join('\n\n').trim();
  return joined.length > maxChars ? joined.slice(0, maxChars) : joined;
}

/**
 * Formatted training context for AI prompts: the user's brief first,
 * then the most relevant excerpts from trained PDFs.
 */
function getMailTrainingContext(query = '', maxChars = 4000) {
  const parts = [];
  const brief = _brief && String(_brief.brief || '').trim();
  const briefBudget = Math.min(brief ? brief.length : 0, 1500);
  if (brief) {
    parts.push(
      '### MAIL BRIEF FROM THE SALES TEAM (follow this for EVERY mail you draft - this overrides your default style):\n' +
        brief.slice(0, briefBudget)
    );
  }

  const remaining = Math.max(500, maxChars - parts.join('\n').length);
  const pdfContext = selectRelevantChunks(query, remaining);
  if (pdfContext) {
    parts.push(
      '### TRAINING FROM OUR PDF DOCUMENTS (use only facts found here; do not invent specifications, prices or certifications):\n' +
        pdfContext
    );
  }

  return parts.join('\n\n').trim();
}

module.exports = {
  loadTraining,
  ensureTrainingLoaded,
  getTrainingStatus,
  saveBrief,
  trainPdf,
  removePdfTraining,
  getMailTrainingContext,
  selectRelevantChunks,
  chunkText,
  tokenize,
  MAX_BRIEF_CHARS,
};
