const test = require('node:test');
const assert = require('node:assert/strict');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { extractPdfText } = require('./pdf_text');
const { chunkText, tokenize, getMailTrainingContext } = require('./training_knowledge');

async function makeTextPdf(lines) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 400]);
  lines.forEach((line, i) => {
    page.drawText(line, { x: 50, y: 320 - i * 40, size: 14, font, color: rgb(0, 0, 0) });
  });
  return Buffer.from(await doc.save());
}

test('extracts text from a generated text PDF', async () => {
  const pdf = await makeTextPdf([
    'SAPCON Radar Level Transmitter for cement silo.',
    'Capvel-FUEL for diesel tank monitoring 4-20mA.',
  ]);
  const text = extractPdfText(pdf);
  assert.match(text, /SAPCON Radar Level Transmitter/);
  assert.match(text, /Capvel-FUEL/);
});

test('returns empty text for non-PDF input', () => {
  assert.equal(extractPdfText(Buffer.from('not a pdf')), '');
});

test('chunkText splits long text into bounded chunks', () => {
  const text = Array.from({ length: 60 }, (_, i) => `Sentence ${i} about radar level.`) .join(' ');
  const chunks = chunkText(text);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.length <= 2400));
  assert.match(chunks.join(' '), /radar level/);
});

test('tokenize drops stop words and short tokens', () => {
  const tokens = tokenize('Please send the Radar Level datasheet for our silo');
  assert.ok(tokens.includes('radar'));
  assert.ok(!tokens.includes('the'));
  assert.ok(!tokens.includes('please'));
});

test('training context is empty before any brief or PDFs are trained', () => {
  assert.equal(getMailTrainingContext('radar silo', 1000), '');
});
