import { inflateRawSync, inflateSync } from 'node:zlib';

export const DEFAULT_MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_STREAM_INFLATE_BYTES = 4 * 1024 * 1024;      // 4 MB per stream
const MAX_DOC_INFLATE_BYTES = 16 * 1024 * 1024;        // 16 MB per PDF
const MAX_STREAMS_TO_INSPECT = 256;

const STREAM_MARKER = Buffer.from('stream', 'ascii');
const ENDSTREAM_MARKER = Buffer.from('endstream', 'ascii');

function decodePdfLiteralString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) break;
    const next = raw[i];
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else if (next === '(' || next === ')' || next === '\\') out += next;
    else if (next === '\r' || next === '\n') {
      if (next === '\r' && raw[i + 1] === '\n') i += 1;
    } else if (next >= '0' && next <= '7') {
      let oct = next;
      if (i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7') {
        i += 1;
        oct += raw[i];
      }
      if (i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7') {
        i += 1;
        oct += raw[i];
      }
      out += String.fromCharCode(parseInt(oct, 8) & 0xff);
    } else {
      out += next;
    }
  }
  return decodePdfEncodedBytes(out);
}

function decodePdfHexString(hex) {
  const clean = hex.replace(/\s+/g, '');
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  let latin = '';
  for (let i = 0; i < padded.length; i += 2) {
    const code = parseInt(padded.slice(i, i + 2), 16);
    if (!Number.isNaN(code)) latin += String.fromCharCode(code);
  }
  return decodePdfEncodedBytes(latin);
}

function decodePdfEncodedBytes(latin) {
  if (!latin) return '';
  // UTF-16BE BOM (FE FF)
  if (latin.length >= 2 && latin.charCodeAt(0) === 0xfe && latin.charCodeAt(1) === 0xff) {
    const buf = Buffer.alloc(latin.length - 2);
    for (let i = 2; i < latin.length; i += 1) {
      buf[i - 2] = latin.charCodeAt(i) & 0xff;
    }
    let text = '';
    for (let i = 0; i + 1 < buf.length; i += 2) {
      text += String.fromCharCode((buf[i] << 8) | buf[i + 1]);
    }
    return text.replace(/\u0000/g, '').trim();
  }
  // UTF-8 BOM (EF BB BF)
  if (
    latin.length >= 3 &&
    latin.charCodeAt(0) === 0xef &&
    latin.charCodeAt(1) === 0xbb &&
    latin.charCodeAt(2) === 0xbf
  ) {
    return Buffer.from(latin.slice(3), 'latin1').toString('utf8').trim();
  }
  return latin.replace(/\u0000/g, '').trim();
}

function extractDictStringValue(text, keyName) {
  const keyRe = new RegExp(`/${keyName}(?![A-Za-z0-9_])\\s*`, 'g');
  let match;
  while ((match = keyRe.exec(text)) !== null) {
    const pos = match.index + match[0].length;
    const ch = text[pos];
    if (ch === '(') {
      let depth = 1;
      let i = pos + 1;
      let raw = '';
      while (i < text.length && depth > 0) {
        const c = text[i];
        if (c === '\\') {
          raw += c + (text[i + 1] ?? '');
          i += 2;
          continue;
        }
        if (c === '(') depth += 1;
        else if (c === ')') {
          depth -= 1;
          if (depth === 0) break;
        }
        raw += c;
        i += 1;
      }
      const decoded = decodePdfLiteralString(raw);
      if (decoded) return decoded;
    } else if (ch === '<' && text[pos + 1] !== '<') {
      const end = text.indexOf('>', pos + 1);
      if (end > pos) {
        const decoded = decodePdfHexString(text.slice(pos + 1, end));
        if (decoded) return decoded;
      }
    }
  }
  return null;
}

function safeInflate(streamBuf, budget) {
  if (!streamBuf || streamBuf.length === 0 || budget.remaining <= 0) return null;
  const maxOutputLength = Math.min(MAX_STREAM_INFLATE_BYTES, budget.remaining);
  try {
    const out = inflateSync(streamBuf, { maxOutputLength });
    budget.remaining -= out.length;
    return out;
  } catch {
    try {
      const out = inflateRawSync(streamBuf, { maxOutputLength });
      budget.remaining -= out.length;
      return out;
    } catch {
      return null;
    }
  }
}

function unapplyPngPredictor(data, predictor, columns) {
  if (predictor < 10 || columns <= 0) return data;
  const stride = columns + 1;
  const rows = Math.floor(data.length / stride);
  if (rows <= 0) return data;
  const out = Buffer.alloc(rows * columns);
  for (let r = 0; r < rows; r += 1) {
    const filter = data[r * stride];
    const rowStart = r * stride + 1;
    const outStart = r * columns;
    for (let c = 0; c < columns; c += 1) {
      const raw = data[rowStart + c];
      const left = c > 0 ? out[outStart + c - 1] : 0;
      const up = r > 0 ? out[outStart - columns + c] : 0;
      const upLeft = r > 0 && c > 0 ? out[outStart - columns + c - 1] : 0;
      let val = raw;
      if (filter === 1) val = (raw + left) & 0xff;
      else if (filter === 2) val = (raw + up) & 0xff;
      else if (filter === 3) val = (raw + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const paeth = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        val = (raw + paeth) & 0xff;
      }
      out[outStart + c] = val;
    }
  }
  return out;
}

function findDictEnd(raw, startIdx, limitIdx) {
  let i = startIdx;
  while (i < limitIdx && /\s/.test(raw[i])) i += 1;
  if (raw[i] !== '<' || raw[i + 1] !== '<') return -1;
  let dictDepth = 0;
  let parenDepth = 0;
  while (i < limitIdx) {
    const ch = raw[i];
    if (parenDepth > 0) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '(') parenDepth += 1;
      else if (ch === ')') parenDepth -= 1;
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth = 1;
      i += 1;
      continue;
    }
    if (ch === '<' && raw[i + 1] === '<') {
      dictDepth += 1;
      i += 2;
      continue;
    }
    if (ch === '>' && raw[i + 1] === '>') {
      dictDepth -= 1;
      i += 2;
      if (dictDepth === 0) return i;
      continue;
    }
    i += 1;
  }
  return -1;
}

function parseIndirectObjects(buf) {
  const objects = [];
  const raw = buf.toString('latin1');
  const objHeaderRe = /(?:^|[\r\n\s])(\d+)\s+(\d+)\s+obj\b/g;
  let match;
  while ((match = objHeaderRe.exec(raw)) !== null) {
    const objNum = Number(match[1]);
    const bodyStart = match.index + match[0].length;
    const dictEnd = findDictEnd(raw, bodyStart, raw.length);

    let dictText;
    let streamBytes = null;
    let searchEndObjFrom = bodyStart;

    if (dictEnd !== -1) {
      dictText = raw.slice(bodyStart, dictEnd);
      const afterDict = raw.slice(dictEnd, Math.min(raw.length, dictEnd + 32));
      const streamMatch = /^\s*stream(?:\r\n|\n|\r)/.exec(afterDict);
      if (streamMatch) {
        const streamDataStart = dictEnd + streamMatch[0].length;
        const endStreamIdx = buf.indexOf(ENDSTREAM_MARKER, streamDataStart);
        if (endStreamIdx !== -1) {
          let trimEnd = endStreamIdx;
          while (trimEnd > streamDataStart && (buf[trimEnd - 1] === 0x0a || buf[trimEnd - 1] === 0x0d)) {
            trimEnd -= 1;
          }
          streamBytes = buf.subarray(streamDataStart, trimEnd);
          searchEndObjFrom = endStreamIdx + ENDSTREAM_MARKER.length;
        }
      } else {
        searchEndObjFrom = dictEnd;
      }
    }

    const endObjIdx = raw.indexOf('endobj', searchEndObjFrom);
    if (endObjIdx === -1) break;
    if (dictEnd === -1) {
      dictText = raw.slice(bodyStart, endObjIdx);
    }

    objects.push({ objNum, dictText, streamBytes });
    objHeaderRe.lastIndex = endObjIdx + 6;
  }
  return objects;
}

function decodeObjectStream(obj, budget) {
  if (!obj.streamBytes) return null;
  const dict = obj.dictText;
  const hasFlate = /\/FlateDecode\b/.test(dict);
  const hasUnsupportedFilter = /\/(?:DCTDecode|JPXDecode|JBIG2Decode|CCITTFaxDecode|LZWDecode|RunLengthDecode)\b/.test(dict);
  if (hasUnsupportedFilter) return null;

  let data = obj.streamBytes;
  if (hasFlate) {
    data = safeInflate(data, budget);
    if (!data) return null;
    const predMatch = /\/Predictor\s+(\d+)/.exec(dict);
    const colsMatch = /\/Columns\s+(\d+)/.exec(dict);
    if (predMatch) {
      const predictor = Number(predMatch[1]);
      const columns = colsMatch ? Number(colsMatch[1]) : 1;
      if (predictor >= 10) {
        data = unapplyPngPredictor(data, predictor, columns);
      }
    }
  }
  return data;
}

function extractTextCharsFromContentStream(streamText) {
  if (!streamText) return 0;
  // Quick reject non-content streams (e.g. XMP XML or binary font files).
  if (streamText.includes('<?xpacket') || streamText.includes('<x:xmpmeta')) return 0;

  let chars = 0;

  // Match literal strings followed by Tj / ' / "
  const tjLiteralRe = /\(((?:\\.|[^\\()])*)\)\s*(?:Tj|'|")/g;
  let m;
  while ((m = tjLiteralRe.exec(streamText)) !== null) {
    const decoded = decodePdfLiteralString(m[1]).replace(/\s+/g, '');
    chars += decoded.length;
  }

  // Match hex strings followed by Tj
  const tjHexRe = /<([0-9A-Fa-f\s]{2,})>\s*Tj/g;
  while ((m = tjHexRe.exec(streamText)) !== null) {
    const clean = m[1].replace(/\s+/g, '');
    chars += Math.floor(clean.length / 2);
  }

  // Match array TJ operators: [(Hello) -20 (World)] TJ
  const tjArrayRe = /\[([^\]]{1,8000})\]\s*TJ/g;
  while ((m = tjArrayRe.exec(streamText)) !== null) {
    const inner = m[1];
    const litRe = /\(((?:\\.|[^\\()])*)\)/g;
    let lm;
    while ((lm = litRe.exec(inner)) !== null) {
      const decoded = decodePdfLiteralString(lm[1]).replace(/\s+/g, '');
      chars += decoded.length;
    }
    const hexRe = /<([0-9A-Fa-f\s]{2,})>/g;
    let hm;
    while ((hm = hexRe.exec(inner)) !== null) {
      const clean = hm[1].replace(/\s+/g, '');
      chars += Math.floor(clean.length / 2);
    }
  }

  return chars;
}

function extractXmpMetadata(rawText) {
  const result = { title: null, lang: null, hasPdfUaIdentifier: false };
  const xmpMatch = /<x:xmpmeta[\s\S]*?<\/x:xmpmeta>/i.exec(rawText);
  if (!xmpMatch) return result;
  const xmp = xmpMatch[0];

  const titleMatch = /<dc:title[\s\S]*?<rdf:li[^>]*>([^<]+)<\/rdf:li>/i.exec(xmp);
  if (titleMatch && titleMatch[1].trim()) {
    result.title = titleMatch[1].trim();
  }
  const langMatch = /<dc:language[\s\S]*?<rdf:li[^>]*>([^<]+)<\/rdf:li>/i.exec(xmp);
  if (langMatch && langMatch[1].trim()) {
    result.lang = langMatch[1].trim();
  }
  if (/pdfuaid:part\s*=\s*["']?\d+["']?|<pdfuaid:part>\s*\d+\s*<\/pdfuaid:part>/i.test(xmp)) {
    result.hasPdfUaIdentifier = true;
  }
  return result;
}

/**
 * Inspect a PDF Buffer for deterministic ADA Title II / ISO 14289-1 (PDF/UA)
 * structural accessibility signals. Runs 100% locally with zero dependencies.
 *
 * @param {Buffer|Uint8Array} input
 * @param {{ name?: string, maxBytes?: number }} [options]
 */
export function inspectPdfBuffer(input, options = {}) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const name = options.name || 'document.pdf';
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_PDF_BYTES;

  if (buf.length === 0) {
    return buildErrorResult(name, buf.length, 'Empty file (0 bytes).');
  }
  if (buf.length > maxBytes) {
    return buildErrorResult(
      name,
      buf.length,
      `File size (${buf.length} bytes) exceeds configured limit (${maxBytes} bytes).`
    );
  }

  const headSlice = buf.subarray(0, Math.min(buf.length, 1024)).toString('latin1');
  const versionMatch = /%PDF-(\d+\.\d+)/.exec(headSlice);
  if (!versionMatch) {
    return buildErrorResult(name, buf.length, 'Invalid PDF header (missing %PDF-X.Y signature).');
  }

  const pdfVersion = versionMatch[1];
  const rawText = buf.toString('latin1');
  const objects = parseIndirectObjects(buf);
  const budget = { remaining: MAX_DOC_INFLATE_BYTES };

  // Expand compressed PDF 1.5+ Object Streams (/Type /ObjStm) so Catalog/Info/Pages dicts are visible.
  const objStmTexts = [];
  for (const obj of objects) {
    if (/\/Type\s*\/ObjStm\b/.test(obj.dictText) && obj.streamBytes) {
      const firstMatch = /\/First\s+(\d+)/.exec(obj.dictText);
      const inflated = decodeObjectStream(obj, budget);
      if (inflated) {
        const firstOffset = firstMatch ? Number(firstMatch[1]) : 0;
        const body = inflated.subarray(Math.min(firstOffset, inflated.length)).toString('latin1');
        objStmTexts.push(body);
      }
    }
  }

  const combinedMetaText = objStmTexts.length > 0 ? `${rawText}\n${objStmTexts.join('\n')}` : rawText;

  // Encryption check
  const encrypted = /\/Encrypt\s+(?:\d+\s+\d+\s+R|<<)/.test(combinedMetaText);

  // Page count: prefer exact /Type /Page dictionary count, fallback to /Pages /Count
  const pageMatches = combinedMetaText.match(/\/Type\s*\/Page(?![A-Za-z0-9_])/g) || [];
  let pageCount = pageMatches.length;
  if (pageCount === 0) {
    const countMatches = [...combinedMetaText.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,400}?\/Count\s+(\d+)/g)];
    if (countMatches.length > 0) {
      pageCount = Math.max(...countMatches.map((m) => Number(m[1])));
    }
  }

  // Structural & metadata signals
  const hasStructTreeRoot = /\/StructTreeRoot\s+(?:\d+\s+\d+\s+R|<<)/.test(combinedMetaText);
  const hasMarkInfo = /\/MarkInfo\s+(?:\d+\s+\d+\s+R|<<)/.test(combinedMetaText);
  const isMarkedTrue = /\/Marked\s+true\b/.test(combinedMetaText);
  const displayDocTitle = /\/DisplayDocTitle\s+true\b/.test(combinedMetaText);

  // Extract XMP metadata (uncompressed or inside a metadata stream)
  let xmp = extractXmpMetadata(rawText);
  if (!xmp.title && !xmp.lang && !xmp.hasPdfUaIdentifier) {
    for (const obj of objects) {
      if (/\/Type\s*\/Metadata\b/.test(obj.dictText) && obj.streamBytes) {
        const decoded = decodeObjectStream(obj, budget);
        if (decoded) {
          xmp = extractXmpMetadata(decoded.toString('utf8'));
          break;
        }
      }
    }
  }

  const title = extractDictStringValue(combinedMetaText, 'Title') || xmp.title || null;
  const lang = extractDictStringValue(combinedMetaText, 'Lang') || xmp.lang || null;
  const hasTitle = Boolean(title && title.trim().length > 0);
  const hasLang = Boolean(lang && lang.trim().length > 0);

  // Text layer vs scanned image inspection
  let extractedCharCount = 0;
  let imageObjectCount = 0;
  let inspectedStreams = 0;

  if (!encrypted) {
    for (const obj of objects) {
      if (/\/Subtype\s*\/Image\b/.test(obj.dictText)) {
        imageObjectCount += 1;
        continue;
      }
      if (!obj.streamBytes) continue;
      if (/\/Type\s*\/(?:ObjStm|XRef|Metadata)\b/.test(obj.dictText)) continue;
      if (/\/Subtype\s*\/(?:Type1C|CIDFontType0C|OpenType)\b/.test(obj.dictText)) continue;
      if (inspectedStreams >= MAX_STREAMS_TO_INSPECT) break;
      inspectedStreams += 1;

      const decoded = decodeObjectStream(obj, budget);
      if (!decoded) continue;
      const streamText = decoded.toString('latin1');
      if (/\b(?:Tj|TJ)\b|'|"/.test(streamText)) {
        extractedCharCount += extractTextCharsFromContentStream(streamText);
      }
    }
  }

  const minTextThreshold = pageCount <= 1 ? 5 : 20;
  const hasTextLayer = !encrypted && extractedCharCount >= minTextThreshold;
  const isLikelyScanned = !encrypted && pageCount > 0 && !hasTextLayer;

  // Determine issues and deterministic triage bucket
  const issues = [];
  if (encrypted) {
    issues.push('Encrypted PDF (/Encrypt detected) — requires decryption or manual remediation');
  } else if (isLikelyScanned) {
    issues.push(
      imageObjectCount > 0
        ? `No extractable text layer detected (${imageObjectCount} image object(s)) — likely scanned image-only PDF`
        : 'No extractable text layer detected — likely scanned or vector-outlined PDF'
    );
  }
  if (!hasStructTreeRoot) {
    issues.push('Missing /StructTreeRoot (untagged PDF — screen readers lack heading/reading-order tree)');
  }
  if (!isMarkedTrue) {
    issues.push('Missing /MarkInfo /Marked true flag');
  }
  if (!hasTitle) {
    issues.push('Missing document /Title metadata');
  }
  if (!hasLang) {
    issues.push('Missing document /Lang metadata (WCAG 3.1.1 Language of Page)');
  }

  let status;
  if (encrypted || isLikelyScanned) {
    status = 'SCANNED_OR_LOCKED';
  } else if (!hasStructTreeRoot || !isMarkedTrue || !hasTitle || !hasLang) {
    status = 'UNSTRUCTURED_DIGITAL';
  } else {
    status = 'PASS_BASIC_SIGNALS';
  }

  const billablePages = Math.max(pageCount, 1);
  const estimatedRemediationUsd =
    status === 'PASS_BASIC_SIGNALS'
      ? { low: 0, high: 0 }
      : { low: billablePages * 5, high: billablePages * 25 };

  return {
    name,
    ok: true,
    status,
    pdfVersion,
    fileSizeBytes: buf.length,
    pageCount,
    signals: {
      encrypted,
      hasTextLayer,
      isLikelyScanned,
      extractedCharCount,
      imageObjectCount,
      hasStructTreeRoot,
      hasMarkInfo,
      isMarkedTrue,
      hasTitle,
      title,
      hasLang,
      lang,
      displayDocTitle,
      hasPdfUaIdentifier: xmp.hasPdfUaIdentifier
    },
    issues,
    estimatedRemediationUsd
  };
}

function buildErrorResult(name, fileSizeBytes, message) {
  return {
    name,
    ok: false,
    status: 'ERROR',
    pdfVersion: null,
    fileSizeBytes,
    pageCount: 0,
    signals: null,
    issues: [message],
    estimatedRemediationUsd: { low: 0, high: 0 },
    error: message
  };
}

export { STREAM_MARKER };
