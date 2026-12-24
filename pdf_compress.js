const { PDFDocument } = require('pdf-lib');

/**
 * Compress a PDF buffer before it is stored.
 *
 * Strategy: re-save the document with object streams and strip metadata that
 * is useless for archived files. Image data cannot be re-encoded with pdf-lib,
 * so if the result is not smaller we keep the original.
 */
async function compressPdf(buffer) {
  const originalSize = buffer.length;
  try {
    const doc = await PDFDocument.load(buffer, { ignoreEncryption: true, updateMetadata: false });

    doc.setTitle('');
    doc.setAuthor('');
    doc.setSubject('');
    doc.setKeywords([]);
    doc.setProducer('SAPCON Workbench');
    doc.setCreator('SAPCON Workbench');

    const saved = await doc.save({ useObjectStreams: true, addDefaultPage: false });
    if (saved.length < originalSize) {
      return {
        buffer: Buffer.from(saved),
        originalSize,
        size: saved.length,
        compressed: true,
        savedBytes: originalSize - saved.length,
      };
    }
  } catch (err) {
    console.warn('PDF compression skipped:', err.message);
  }

  return { buffer, originalSize, size: originalSize, compressed: false, savedBytes: 0 };
}

module.exports = { compressPdf };
