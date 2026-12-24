const zlib = require('zlib');

/**
 * Minimal dependency-free PDF text extraction for AI training.
 *
 * Scans FlateDecode (or plain) content streams, decodes the text-showing
 * operators (Tj / TJ / ' / ") and resolves embedded-font character codes
 * through the document's ToUnicode CMaps when present. Scanned/image-only
 * PDFs yield empty text, which callers surface as "no text found".
 */

function looksTextual(buffer) {
  const sample = buffer.subarray(0, 4096);
  if (!sample.length) return false;
  let printable = 0;
  for (const byte of sample) {
    if (byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte < 127) || byte >= 128) {
      printable += 1;
    }
  }
  return printable / sample.length > 0.9;
}

function getDecodedStreams(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const streams = [];
  let idx = 0;
  while (idx < buf.length && streams.length < 500) {
    const start = buf.indexOf('stream', idx);
    if (start === -1) break;
    let dataStart = start + 'stream'.length;
    if (buf[dataStart] === 13 && buf[dataStart + 1] === 10) dataStart += 2;
    else if (buf[dataStart] === 10 || buf[dataStart] === 13) dataStart += 1;
    const end = buf.indexOf('endstream', dataStart);
    if (end === -1) break;
    let data = buf.subarray(dataStart, end);
    while (data.length && (data[data.length - 1] === 10 || data[data.length - 1] === 13)) {
      data = data.subarray(0, data.length - 1);
    }
    idx = end + 'endstream'.length;

    let decoded = null;
    try {
      decoded = zlib.inflateSync(data);
    } catch (_) {
      try {
        decoded = zlib.inflateRawSync(data);
      } catch (_) {
        decoded = looksTextual(data) ? data : null;
      }
    }
    if (!decoded || decoded.length > 10 * 1024 * 1024) continue;
    streams.push(decoded.toString('latin1'));
  }
  return streams;
}

function decodeUtf16BeHex(hex) {
  const clean = String(hex || '').replace(/\s+/g, '').toUpperCase();
  const bytes = [];
  for (let i = 0; i + 1 < clean.length; i += 2) {
    bytes.push(parseInt(clean.substr(i, 2), 16));
  }
  const swapped = Buffer.alloc(bytes.length - (bytes.length % 2));
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    swapped[i] = bytes[i + 1];
    swapped[i + 1] = bytes[i];
  }
  return swapped.toString('utf16le');
}

/** Parse all ToUnicode bfchar/bfrange mappings into one code -> text map. */
function parseToUnicodeCMaps(streams) {
  const map = new Map();
  const hexPairs = (text) => {
    const pairs = [];
    const re = /<([0-9A-Fa-f\s]+)>/g;
    let m;
    while ((m = re.exec(text))) pairs.push(m[1].replace(/\s+/g, '').toUpperCase());
    return pairs;
  };

  for (const stream of streams) {
    if (!/beginbfchar|beginbfrange/.test(stream)) continue;

    const bfcharBlocks = stream.match(/beginbfchar([\s\S]*?)endbfchar/g) || [];
    for (const block of bfcharBlocks) {
      const hexes = hexPairs(block);
      for (let i = 0; i + 1 < hexes.length; i += 2) {
        map.set(hexes[i], decodeUtf16BeHex(hexes[i + 1]) || hexes[i + 1]);
      }
    }

    const bfrangeBlocks = stream.match(/beginbfrange([\s\S]*?)endbfrange/g) || [];
    for (const block of bfrangeBlocks) {
      for (const line of block.split(/\r?\n/)) {
        const range = line.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]*)\])/);
        if (!range) continue;
        const lo = parseInt(range[1], 16);
        const hi = parseInt(range[2], 16);
        if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo || hi - lo > 10000) continue;
        const width = range[1].length;
        if (range[4] !== undefined) {
          const targets = hexPairs(range[4]);
          targets.forEach((dst, offset) => {
            const code = (lo + offset).toString(16).toUpperCase().padStart(width, '0');
            map.set(code, decodeUtf16BeHex(dst) || dst);
          });
        } else if (range[3]) {
          const start = parseInt(range[3], 16);
          const dstWidth = range[3].length;
          for (let codeValue = lo; codeValue <= hi; codeValue += 1) {
            const code = codeValue.toString(16).toUpperCase().padStart(width, '0');
            const dst = (start + (codeValue - lo)).toString(16).toUpperCase().padStart(dstWidth, '0');
            map.set(code, decodeUtf16BeHex(dst) || dst);
          }
        }
      }
    }
  }
  return map;
}

function decodeHexString(hex, cmap) {
  const clean = String(hex || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  if (!clean) return '';

  if (cmap && cmap.size) {
    for (const chunkSize of [4, 2, 6, 8]) {
      if (clean.length % chunkSize !== 0) continue;
      const chunks = [];
      for (let i = 0; i < clean.length; i += chunkSize) chunks.push(clean.slice(i, i + chunkSize));
      const hits = chunks.filter((chunk) => cmap.has(chunk)).length;
      if (hits > 0 && hits >= Math.ceil(chunks.length * 0.8)) {
        return chunks.map((chunk) => cmap.get(chunk) || '').join('');
      }
    }
  }

  const bytes = [];
  const padded = clean.length % 2 ? clean + '0' : clean;
  for (let i = 0; i < padded.length; i += 2) bytes.push(parseInt(padded.substr(i, 2), 16));

  let start = 0;
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) start = 2;
  const body = bytes.slice(start);
  const zeroEven = body.filter((_, i) => i % 2 === 0 && _ === 0).length;
  if (body.length >= 2 && body.length % 2 === 0 && zeroEven >= Math.max(1, body.length / 4)) {
    return decodeUtf16BeHex(Buffer.from(body).toString('hex'));
  }
  return Buffer.from(body).toString('latin1');
}

function decodeLiteralBytes(value, cmap) {
  if (!cmap || !cmap.size || !value) return value;
  const codes = [...String(value)].map((ch) => ch.charCodeAt(0) & 0xff);
  const keys = codes.map((code) => code.toString(16).toUpperCase().padStart(2, '0'));
  const hits = keys.filter((key) => cmap.has(key)).length;
  if (hits >= Math.ceil(keys.length * 0.9)) {
    return keys.map((key) => cmap.get(key) || '').join('');
  }
  return value;
}

/** Parse a PDF literal string starting at s[i] === '('. */
function parseLiteralString(s, i) {
  let depth = 1;
  let out = '';
  i += 1;
  while (i < s.length && depth > 0) {
    const c = s[i];
    if (c === '\\') {
      const next = s[i + 1] || '';
      const escapes = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };
      if (next in escapes) {
        out += escapes[next];
        i += 2;
      } else if (next >= '0' && next <= '7') {
        let oct = next;
        let j = i + 2;
        while (j < s.length && oct.length < 3 && s[j] >= '0' && s[j] <= '7') {
          oct += s[j];
          j += 1;
        }
        out += String.fromCharCode(parseInt(oct, 8) & 0xff);
        i = j;
      } else if (next === '\n') {
        i += 2;
      } else if (next === '\r') {
        i += s[i + 2] === '\n' ? 3 : 2;
      } else {
        out += next;
        i += 2;
      }
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) {
        i += 1;
        break;
      }
    }
    out += c;
    i += 1;
  }
  return { value: out, end: i };
}

function extractFromContentStream(s, cmap) {
  let out = '';
  const operatorLength = (pos) => {
    const m = String(s).slice(pos, pos + 14).match(/^\s*(Tj|TJ|'|")/);
    return m ? m[0].length : 0;
  };

  let i = 0;
  while (i < s.length) {
    const c = s[i];

    if (c === '(') {
      const { value, end } = parseLiteralString(s, i);
      if (operatorLength(end)) out += decodeLiteralBytes(value, cmap);
      i = end;
      continue;
    }

    if (c === '<' && s[i + 1] !== '<') {
      const close = s.indexOf('>', i + 1);
      if (close === -1) break;
      if (operatorLength(close + 1)) out += decodeHexString(s.slice(i + 1, close), cmap);
      i = close + 1;
      continue;
    }

    if (c === '[') {
      let j = i + 1;
      let text = '';
      let found = false;
      while (j < s.length && s[j] !== ']') {
        if (s[j] === '(') {
          const parsed = parseLiteralString(s, j);
          text += decodeLiteralBytes(parsed.value, cmap);
          found = true;
          j = parsed.end;
        } else if (s[j] === '<' && s[j + 1] !== '<') {
          const close = s.indexOf('>', j + 1);
          if (close === -1) {
            j = s.length;
            break;
          }
          text += decodeHexString(s.slice(j + 1, close), cmap);
          found = true;
          j = close + 1;
        } else if ((s[j] >= '0' && s[j] <= '9') || s[j] === '-') {
          const num = s.slice(j).match(/^-?\d+(?:\.\d+)?/);
          if (num) {
            if (parseFloat(num[0]) < -150) text += ' ';
            j += num[0].length;
          } else {
            j += 1;
          }
        } else {
          j += 1;
        }
      }
      if (found && operatorLength(j + 1)) out += text;
      i = j + 1;
      continue;
    }

    if (c === 'T' && (s.startsWith('Td', i) || s.startsWith('TD', i) || s.startsWith('T*', i))) {
      if (out && !out.endsWith('\n')) out += '\n';
      i += 2;
      continue;
    }

    i += 1;
  }
  return out;
}

function cleanExtractedText(text) {
  return String(text || '')
    .replace(/\u0000/g, '')
    .replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractPdfText(buffer, maxChars = 60000) {
  const streams = getDecodedStreams(buffer);
  if (!streams.length) return '';
  const cmap = parseToUnicodeCMaps(streams);

  const parts = [];
  let total = 0;
  for (const stream of streams) {
    if (!/\bBT\b/.test(stream) || !/(Tj|TJ)/.test(stream)) continue;
    const text = cleanExtractedText(extractFromContentStream(stream, cmap));
    if (!text) continue;
    parts.push(text);
    total += text.length;
    if (total >= maxChars) break;
  }

  return cleanExtractedText(parts.join('\n')).slice(0, maxChars);
}

module.exports = {
  extractPdfText,
  decodeHexString,
  parseToUnicodeCMaps,
  getDecodedStreams,
};
