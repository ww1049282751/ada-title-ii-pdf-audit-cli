import { inflateRawSync, inflateSync } from 'node:zlib';

export const DEFAULT_MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_STREAM_INFLATE_BYTES = 4 * 1024 * 1024;      // 4 MB per stream
const MAX_DOC_INFLATE_BYTES = 16 * 1024 * 1024;        // 16 MB per PDF
const MAX_STREAMS_TO_INSPECT = 256;
const MAX_REF_DEPTH = 4;

const STREAM_MARKER = Buffer.from('stream', 'ascii');
const ENDSTREAM_MARKER = Buffer.from('endstream', 'ascii');

function isPdfWhitespaceCode(code) {
  return (
    code === 0x00 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x20
  );
}

function isPdfDelimiterCode(code) {
  return (
    code === 0x28 || // (
    code === 0x29 || // )
    code === 0x3c || // <
    code === 0x3e || // >
    code === 0x5b || // [
    code === 0x5d || // ]
    code === 0x7b || // {
    code === 0x7d || // }
    code === 0x2f || // /
    code === 0x25    // %
  );
}

function skipWsAndComments(str, pos, limit = str.length) {
  let i = pos;
  while (i < limit) {
    const code = str.charCodeAt(i);
    if (isPdfWhitespaceCode(code)) {
      i += 1;
      continue;
    }
    if (code === 0x25) {
      // PDF comment: '%' until CR or LF
      i += 1;
      while (i < limit) {
        const c = str.charCodeAt(i);
        if (c === 0x0a || c === 0x0d) break;
        i += 1;
      }
      continue;
    }
    break;
  }
  return i;
}

function readLiteralStringEnd(str, startIdx, limit = str.length) {
  let depth = 1;
  let i = startIdx + 1;
  while (i < limit && depth > 0) {
    const ch = str[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return limit;
}

function readHexStringEnd(str, startIdx, limit = str.length) {
  const end = str.indexOf('>', startIdx + 1);
  if (end === -1 || end >= limit) return limit;
  return end + 1;
}

function decodePdfName(rawName) {
  if (!rawName.includes('#')) return rawName;
  return rawName.replace(/#([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function readNameToken(str, startIdx, limit = str.length) {
  let i = startIdx + 1;
  while (i < limit) {
    const code = str.charCodeAt(i);
    if (isPdfWhitespaceCode(code) || isPdfDelimiterCode(code)) break;
    i += 1;
  }
  const rawBody = str.slice(startIdx + 1, i);
  const name = decodePdfName(rawBody);
  return { type: 'name', name, raw: str.slice(startIdx, i), end: i };
}

function readBalancedDictEnd(str, startIdx, limit = str.length) {
  let i = startIdx;
  if (str[i] !== '<' || str[i + 1] !== '<') return -1;
  let depth = 0;
  while (i < limit) {
    const ch = str[i];
    if (ch === '%') {
      i += 1;
      while (i < limit && str[i] !== '\n' && str[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '(') {
      i = readLiteralStringEnd(str, i, limit);
      continue;
    }
    if (ch === '<' && str[i + 1] === '<') {
      depth += 1;
      i += 2;
      continue;
    }
    if (ch === '<') {
      i = readHexStringEnd(str, i, limit);
      continue;
    }
    if (ch === '>' && str[i + 1] === '>') {
      depth -= 1;
      i += 2;
      if (depth === 0) return i;
      continue;
    }
    i += 1;
  }
  return -1;
}

function readBalancedArrayEnd(str, startIdx, limit = str.length) {
  let i = startIdx;
  if (str[i] !== '[') return -1;
  let depth = 0;
  while (i < limit) {
    const ch = str[i];
    if (ch === '%') {
      i += 1;
      while (i < limit && str[i] !== '\n' && str[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '(') {
      i = readLiteralStringEnd(str, i, limit);
      continue;
    }
    if (ch === '<' && str[i + 1] === '<') {
      const dictEnd = readBalancedDictEnd(str, i, limit);
      if (dictEnd === -1) return -1;
      i = dictEnd;
      continue;
    }
    if (ch === '<') {
      i = readHexStringEnd(str, i, limit);
      continue;
    }
    if (ch === '[') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ']') {
      depth -= 1;
      i += 1;
      if (depth === 0) return i;
      continue;
    }
    i += 1;
  }
  return -1;
}

function readRegularToken(str, startIdx, limit = str.length) {
  let i = startIdx;
  while (i < limit) {
    const code = str.charCodeAt(i);
    if (isPdfWhitespaceCode(code) || isPdfDelimiterCode(code)) break;
    i += 1;
  }
  return { raw: str.slice(startIdx, i), end: i };
}

function readPdfValue(str, startIdx, limit = str.length) {
  const pos = skipWsAndComments(str, startIdx, limit);
  if (pos >= limit) return null;

  const ch = str[pos];
  if (ch === '<' && str[pos + 1] === '<') {
    const end = readBalancedDictEnd(str, pos, limit);
    const sliceEnd = end === -1 ? limit : end;
    return { type: 'dict', raw: str.slice(pos, sliceEnd), start: pos, end: sliceEnd };
  }
  if (ch === '<') {
    const end = readHexStringEnd(str, pos, limit);
    const closed = end > pos + 1 && str[end - 1] === '>';
    const raw = closed ? str.slice(pos + 1, end - 1) : str.slice(pos + 1, end);
    return { type: 'hex', raw, start: pos, end };
  }
  if (ch === '(') {
    const end = readLiteralStringEnd(str, pos, limit);
    const closed = end > pos + 1 && str[end - 1] === ')';
    const raw = closed ? str.slice(pos + 1, end - 1) : str.slice(pos + 1, end);
    return { type: 'literal', raw, start: pos, end };
  }
  if (ch === '[') {
    const end = readBalancedArrayEnd(str, pos, limit);
    const sliceEnd = end === -1 ? limit : end;
    return { type: 'array', raw: str.slice(pos, sliceEnd), start: pos, end: sliceEnd };
  }
  if (ch === '/') {
    return readNameToken(str, pos, limit);
  }
  if ((ch === '>' && str[pos + 1] === '>') || ch === ']') {
    return null;
  }

  const tok = readRegularToken(str, pos, limit);
  if (!tok.raw) return null;

  // Check for indirect reference: <objNum> <genNum> R
  if (/^\d+$/.test(tok.raw)) {
    const nextPos = skipWsAndComments(str, tok.end, limit);
    if (nextPos < limit && str[nextPos] >= '0' && str[nextPos] <= '9') {
      const genTok = readRegularToken(str, nextPos, limit);
      if (/^\d+$/.test(genTok.raw)) {
        const refPos = skipWsAndComments(str, genTok.end, limit);
        if (refPos < limit && str[refPos] === 'R') {
          const rTok = readRegularToken(str, refPos, limit);
          if (rTok.raw === 'R') {
            return {
              type: 'ref',
              objNum: Number(tok.raw),
              genNum: Number(genTok.raw),
              raw: `${tok.raw} ${genTok.raw} R`,
              start: pos,
              end: rTok.end
            };
          }
        }
      }
    }
    return { type: 'number', value: Number(tok.raw), raw: tok.raw, start: pos, end: tok.end };
  }

  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(tok.raw)) {
    return { type: 'number', value: Number(tok.raw), raw: tok.raw, start: pos, end: tok.end };
  }

  return { type: 'keyword', raw: tok.raw, start: pos, end: tok.end };
}

/**
 * Parse only the direct top-level key/value entries of a PDF dictionary `<< ... >>`.
 * Nested dictionaries (e.g. inline `/Outlines` or `/ViewerPreferences`) are captured
 * as opaque value tokens so their keys never leak into the enclosing dictionary.
 */
function parseDictTopLevel(str, startIdx = 0, limit = str.length) {
  let pos = skipWsAndComments(str, startIdx, limit);
  if (pos + 1 >= limit || str[pos] !== '<' || str[pos + 1] !== '<') {
    return null;
  }
  pos += 2;
  const entries = new Map();

  while (pos < limit) {
    pos = skipWsAndComments(str, pos, limit);
    if (pos >= limit) {
      return { entries, end: limit, closed: false };
    }
    if (str[pos] === '>' && str[pos + 1] === '>') {
      return { entries, end: pos + 2, closed: true };
    }
    if (str[pos] !== '/') {
      // Malformed token inside dictionary; advance safely to avoid stalling.
      const skipped = readPdfValue(str, pos, limit);
      if (!skipped || skipped.end <= pos) break;
      pos = skipped.end;
      continue;
    }

    const keyTok = readNameToken(str, pos, limit);
    pos = keyTok.end;
    const valTok = readPdfValue(str, pos, limit);
    if (!valTok) break;
    entries.set(keyTok.name, valTok);
    pos = valTok.end;
  }

  return { entries, end: pos, closed: false };
}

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
  if (!clean) return '';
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
    let text = '';
    for (let i = 2; i + 1 < latin.length; i += 2) {
      const codeUnit = ((latin.charCodeAt(i) & 0xff) << 8) | (latin.charCodeAt(i + 1) & 0xff);
      text += String.fromCharCode(codeUnit);
    }
    return text.replace(/\u0000/g, '').trim();
  }
  // UTF-16LE BOM (FF FE)
  if (latin.length >= 2 && latin.charCodeAt(0) === 0xff && latin.charCodeAt(1) === 0xfe) {
    let text = '';
    for (let i = 2; i + 1 < latin.length; i += 2) {
      const codeUnit = (latin.charCodeAt(i) & 0xff) | ((latin.charCodeAt(i + 1) & 0xff) << 8);
      text += String.fromCharCode(codeUnit);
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

function decodeStringToken(token) {
  if (!token) return null;
  if (token.type === 'literal') {
    const decoded = decodePdfLiteralString(token.raw);
    return decoded || null;
  }
  if (token.type === 'hex') {
    const decoded = decodePdfHexString(token.raw);
    return decoded || null;
  }
  return null;
}

function resolveIndirectToken(token, objectsByNum, depth = 0) {
  if (!token || depth > MAX_REF_DEPTH) return null;
  if (token.type !== 'ref') return token;
  const obj = objectsByNum.get(token.objNum);
  if (!obj) return null;
  if (obj.dictEntries) {
    return { type: 'dict', entries: obj.dictEntries, obj };
  }
  if (obj.valueToken) {
    return resolveIndirectToken(obj.valueToken, objectsByNum, depth + 1);
  }
  return null;
}

function resolveDictEntries(token, objectsByNum, depth = 0) {
  if (!token || depth > MAX_REF_DEPTH) return null;
  if (token.type === 'dict') {
    if (token.entries) return token.entries;
    const parsed = parseDictTopLevel(token.raw);
    return parsed ? parsed.entries : null;
  }
  if (token.type === 'ref') {
    const obj = objectsByNum.get(token.objNum);
    if (!obj) return null;
    if (obj.dictEntries) return obj.dictEntries;
    if (obj.valueToken) return resolveDictEntries(obj.valueToken, objectsByNum, depth + 1);
  }
  return null;
}

function resolveStringValue(token, objectsByNum) {
  const resolved = resolveIndirectToken(token, objectsByNum);
  return decodeStringToken(resolved);
}

function resolveBooleanValue(token, objectsByNum) {
  const resolved = resolveIndirectToken(token, objectsByNum);
  if (!resolved || resolved.type !== 'keyword') return null;
  if (resolved.raw === 'true') return true;
  if (resolved.raw === 'false') return false;
  return null;
}

function isNullToken(token) {
  return !token || (token.type === 'keyword' && token.raw === 'null');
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

function findStreamEnd(buf, raw, streamDataStart, dictEntries) {
  const lengthTok = dictEntries?.get('Length');
  if (lengthTok && lengthTok.type === 'number' && Number.isInteger(lengthTok.value) && lengthTok.value >= 0) {
    const candidateEnd = streamDataStart + lengthTok.value;
    if (candidateEnd <= buf.length) {
      let checkPos = candidateEnd;
      while (checkPos < raw.length && (raw[checkPos] === '\r' || raw[checkPos] === '\n' || raw[checkPos] === ' ')) {
        checkPos += 1;
      }
      if (raw.startsWith('endstream', checkPos)) {
        return {
          streamBytes: buf.subarray(streamDataStart, candidateEnd),
          afterEndStream: checkPos + ENDSTREAM_MARKER.length
        };
      }
    }
  }

  const endStreamIdx = buf.indexOf(ENDSTREAM_MARKER, streamDataStart);
  if (endStreamIdx === -1) return null;
  let trimEnd = endStreamIdx;
  if (trimEnd > streamDataStart && buf[trimEnd - 1] === 0x0a) trimEnd -= 1;
  if (trimEnd > streamDataStart && buf[trimEnd - 1] === 0x0d) trimEnd -= 1;
  return {
    streamBytes: buf.subarray(streamDataStart, trimEnd),
    afterEndStream: endStreamIdx + ENDSTREAM_MARKER.length
  };
}

function parseIndirectObjects(buf, raw) {
  const objects = [];
  const spans = [];
  const objHeaderRe = /(?:^|[\r\n\s])(\d+)\s+(\d+)\s+obj(?![A-Za-z0-9_])/g;
  let match;

  while ((match = objHeaderRe.exec(raw)) !== null) {
    const objNum = Number(match[1]);
    const genNum = Number(match[2]);
    const leadingWs = match[0].length - match[0].trimStart().length;
    const objStart = match.index + leadingWs;
    const bodyStart = skipWsAndComments(raw, match.index + match[0].length, raw.length);

    let dictEntries = null;
    let dictText = '';
    let valueToken = null;
    let streamBytes = null;
    let searchEndObjFrom = bodyStart;

    if (bodyStart + 1 < raw.length && raw[bodyStart] === '<' && raw[bodyStart + 1] === '<') {
      const parsedDict = parseDictTopLevel(raw, bodyStart, raw.length);
      if (parsedDict && parsedDict.closed) {
        dictEntries = parsedDict.entries;
        dictText = raw.slice(bodyStart, parsedDict.end);
        const afterDictPos = skipWsAndComments(raw, parsedDict.end, Math.min(raw.length, parsedDict.end + 128));
        if (raw.startsWith('stream', afterDictPos)) {
          const afterMarker = afterDictPos + 6;
          let streamDataStart = -1;
          if (raw[afterMarker] === '\r' && raw[afterMarker + 1] === '\n') {
            streamDataStart = afterMarker + 2;
          } else if (raw[afterMarker] === '\n' || raw[afterMarker] === '\r') {
            streamDataStart = afterMarker + 1;
          }
          if (streamDataStart !== -1) {
            const streamInfo = findStreamEnd(buf, raw, streamDataStart, dictEntries);
            if (streamInfo) {
              streamBytes = streamInfo.streamBytes;
              searchEndObjFrom = streamInfo.afterEndStream;
            }
          }
        } else {
          searchEndObjFrom = parsedDict.end;
        }
      }
    } else {
      valueToken = readPdfValue(raw, bodyStart, raw.length);
      if (valueToken) {
        searchEndObjFrom = valueToken.end;
      }
    }

    const endObjIdx = raw.indexOf('endobj', searchEndObjFrom);
    if (endObjIdx === -1) break;
    const endOffset = endObjIdx + 6;

    if (!dictEntries) {
      dictText = raw.slice(bodyStart, endObjIdx);
    }

    objects.push({
      objNum,
      genNum,
      offset: objStart,
      endOffset,
      dictEntries,
      dictText,
      valueToken,
      streamBytes
    });
    spans.push([objStart, endOffset]);
    objHeaderRe.lastIndex = endOffset;
  }

  return { objects, spans };
}

function isOffsetInsideSpans(offset, spans) {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end] = spans[mid];
    if (offset < start) hi = mid - 1;
    else if (offset >= end) lo = mid + 1;
    else return true;
  }
  return false;
}

/**
 * Collect all file-level trailer dictionaries (both traditional `trailer << ... >>`
 * outside object bodies and PDF 1.5+ `/Type /XRef` cross-reference stream objects)
 * and merge them in file-offset order so incremental updates override earlier entries.
 */
function parseMergedTrailer(raw, topObjects, objectSpans) {
  const candidates = [];

  const trailerRe = /(?:^|[\r\n\s])trailer(?![A-Za-z0-9_])/g;
  let match;
  while ((match = trailerRe.exec(raw)) !== null) {
    const leadingWs = match[0].length - match[0].trimStart().length;
    const kwStart = match.index + leadingWs;
    if (isOffsetInsideSpans(kwStart, objectSpans)) continue;

    const dictStart = skipWsAndComments(raw, match.index + match[0].length, raw.length);
    if (raw[dictStart] === '<' && raw[dictStart + 1] === '<') {
      const parsed = parseDictTopLevel(raw, dictStart, raw.length);
      if (parsed && parsed.closed) {
        candidates.push({ offset: kwStart, entries: parsed.entries });
        trailerRe.lastIndex = parsed.end;
      }
    }
  }

  for (const obj of topObjects) {
    if (obj.dictEntries && obj.dictEntries.get('Type')?.name === 'XRef') {
      candidates.push({ offset: obj.offset, entries: obj.dictEntries });
    }
  }

  candidates.sort((a, b) => a.offset - b.offset);

  const merged = new Map();
  for (const candidate of candidates) {
    for (const [key, val] of candidate.entries.entries()) {
      merged.set(key, val);
    }
  }
  return merged;
}

function getFilterNames(dictEntries, objectsByNum) {
  const filterTok = dictEntries?.get('Filter');
  if (!filterTok) return [];
  const resolved = resolveIndirectToken(filterTok, objectsByNum) || filterTok;
  if (resolved.type === 'name') return [resolved.name];
  if (resolved.type === 'array') {
    const names = [];
    const nameRe = /\/([A-Za-z0-9_#]+)/g;
    let m;
    while ((m = nameRe.exec(resolved.raw)) !== null) {
      names.push(decodePdfName(m[1]));
    }
    return names;
  }
  return [];
}

function decodeObjectStream(obj, budget, objectsByNum = new Map()) {
  if (!obj?.streamBytes) return null;
  const filters = getFilterNames(obj.dictEntries, objectsByNum);
  const unsupported = filters.some((f) => f !== 'FlateDecode' && f !== 'Fl');
  if (unsupported) return null;

  let data = obj.streamBytes;
  for (const f of filters) {
    if (f === 'FlateDecode' || f === 'Fl') {
      data = safeInflate(data, budget);
      if (!data) return null;
    }
  }

  if (filters.length > 0 && obj.dictEntries) {
    const decodeParms = resolveDictEntries(obj.dictEntries.get('DecodeParms'), objectsByNum);
    const predTok = decodeParms?.get('Predictor');
    const colsTok = decodeParms?.get('Columns');
    const predictor = predTok?.type === 'number' ? predTok.value : 0;
    const columns = colsTok?.type === 'number' ? colsTok.value : 1;
    if (predictor >= 10) {
      data = unapplyPngPredictor(data, predictor, columns);
    }
  }

  return data;
}

function parseCompressedObjectStream(objStmObj, budget, objectsByNum) {
  const nTok = objStmObj.dictEntries?.get('N');
  const firstTok = objStmObj.dictEntries?.get('First');
  if (nTok?.type !== 'number' || firstTok?.type !== 'number') {
    return { ok: false, objects: [] };
  }
  const count = nTok.value;
  const firstOffset = firstTok.value;
  if (!Number.isInteger(count) || count <= 0 || !Number.isInteger(firstOffset) || firstOffset < 0) {
    return { ok: false, objects: [] };
  }

  const inflated = decodeObjectStream(objStmObj, budget, objectsByNum);
  if (!inflated || firstOffset > inflated.length) {
    return { ok: false, objects: [] };
  }

  const headerText = inflated.subarray(0, firstOffset).toString('latin1');
  const nums = headerText.match(/\d+/g) || [];
  const pairCount = Math.min(count, Math.floor(nums.length / 2));
  const indexEntries = [];
  for (let i = 0; i < pairCount; i += 1) {
    indexEntries.push({
      objNum: Number(nums[i * 2]),
      relOffset: Number(nums[i * 2 + 1])
    });
  }
  indexEntries.sort((a, b) => a.relOffset - b.relOffset);

  const extracted = [];
  for (let i = 0; i < indexEntries.length; i += 1) {
    const start = firstOffset + indexEntries[i].relOffset;
    const end = i + 1 < indexEntries.length ? firstOffset + indexEntries[i + 1].relOffset : inflated.length;
    if (start < firstOffset || start >= inflated.length || end <= start) continue;

    const bodyText = inflated.subarray(start, Math.min(end, inflated.length)).toString('latin1');
    const trimmedStart = skipWsAndComments(bodyText, 0, bodyText.length);
    let dictEntries = null;
    let valueToken = null;
    if (bodyText[trimmedStart] === '<' && bodyText[trimmedStart + 1] === '<') {
      const parsed = parseDictTopLevel(bodyText, trimmedStart, bodyText.length);
      if (parsed && parsed.closed) {
        dictEntries = parsed.entries;
      }
    } else {
      valueToken = readPdfValue(bodyText, trimmedStart, bodyText.length);
    }

    extracted.push({
      objNum: indexEntries[i].objNum,
      genNum: 0,
      offset: objStmObj.offset,
      endOffset: objStmObj.endOffset,
      dictEntries,
      dictText: bodyText,
      valueToken,
      streamBytes: null,
      fromObjStm: true
    });
  }

  return { ok: true, objects: extracted };
}

function decodeXmlEntities(str) {
  return str.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = parseInt(entity.slice(2), 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    if (entity.startsWith('#')) {
      const code = parseInt(entity.slice(1), 10);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return _;
  });
}

function extractXmpMetadata(rawText) {
  const result = { title: null, lang: null, hasPdfUaIdentifier: false };
  if (!rawText) return result;
  const xmpMatch =
    /<x:xmpmeta\b[\s\S]*?<\/x:xmpmeta>/i.exec(rawText) ||
    /<rdf:RDF\b[\s\S]*?<\/rdf:RDF>/i.exec(rawText);
  if (!xmpMatch) return result;
  const xmp = xmpMatch[0];

  // dc:title (prefer xml:lang="x-default", fallback to first non-empty rdf:li or direct text)
  const titleBlockMatch = /<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i.exec(xmp);
  if (titleBlockMatch) {
    const inner = titleBlockMatch[1];
    const liRe = /<rdf:li\b([^>]*)>([\s\S]*?)<\/rdf:li>/gi;
    let firstTitle = null;
    let defaultTitle = null;
    let liMatch;
    while ((liMatch = liRe.exec(inner)) !== null) {
      const attrs = liMatch[1] || '';
      const text = decodeXmlEntities(liMatch[2]).trim();
      if (!text) continue;
      if (!firstTitle) firstTitle = text;
      if (/\bxml:lang\s*=\s*["']x-default["']/i.test(attrs)) {
        defaultTitle = text;
        break;
      }
    }
    if (defaultTitle || firstTitle) {
      result.title = defaultTitle || firstTitle;
    } else if (!inner.includes('<')) {
      const plain = decodeXmlEntities(inner).trim();
      if (plain) result.title = plain;
    }
  } else {
    const attrTitleMatch = /\bdc:title\s*=\s*["']([^"']+)["']/i.exec(xmp);
    if (attrTitleMatch) {
      const attrTitle = decodeXmlEntities(attrTitleMatch[1]).trim();
      if (attrTitle) result.title = attrTitle;
    }
  }

  // dc:language (preferred XMP language field), fallback to non-x-default xml:lang
  const langBlockMatch = /<dc:language\b[^>]*>([\s\S]*?)<\/dc:language>/i.exec(xmp);
  if (langBlockMatch) {
    const inner = langBlockMatch[1];
    const liRe = /<rdf:li\b[^>]*>([\s\S]*?)<\/rdf:li>/gi;
    let liMatch;
    while ((liMatch = liRe.exec(inner)) !== null) {
      const candidate = decodeXmlEntities(liMatch[1]).trim();
      if (candidate && candidate.toLowerCase() !== 'x-default') {
        result.lang = candidate;
        break;
      }
    }
    if (!result.lang && !inner.includes('<')) {
      const plain = decodeXmlEntities(inner).trim();
      if (plain && plain.toLowerCase() !== 'x-default') {
        result.lang = plain;
      }
    }
  }

  if (!result.lang) {
    const xmlLangRe = /\bxml:lang\s*=\s*["']([^"']+)["']/gi;
    let lm;
    while ((lm = xmlLangRe.exec(xmp)) !== null) {
      const candidate = decodeXmlEntities(lm[1]).trim();
      if (candidate && candidate.toLowerCase() !== 'x-default') {
        result.lang = candidate;
        break;
      }
    }
  }

  if (/pdfuaid:part\s*=\s*["']?\d+["']?|<pdfuaid:part>\s*\d+\s*<\/pdfuaid:part>/i.test(xmp)) {
    result.hasPdfUaIdentifier = true;
  }
  return result;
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

function countPages(objectsByNum, catalogDict) {
  let directPages = 0;
  for (const obj of objectsByNum.values()) {
    if (obj.dictEntries && obj.dictEntries.get('Type')?.name === 'Page') {
      directPages += 1;
    }
  }
  if (directPages > 0) return directPages;

  // Fallback to Catalog /Pages -> /Count, then any /Type /Pages object
  if (catalogDict) {
    const pagesDict = resolveDictEntries(catalogDict.get('Pages'), objectsByNum);
    const countTok = pagesDict?.get('Count');
    if (countTok?.type === 'number' && Number.isInteger(countTok.value) && countTok.value > 0) {
      return countTok.value;
    }
  }

  let maxCount = 0;
  for (const obj of objectsByNum.values()) {
    if (obj.dictEntries && obj.dictEntries.get('Type')?.name === 'Pages') {
      const countTok = obj.dictEntries.get('Count');
      if (countTok?.type === 'number' && Number.isInteger(countTok.value) && countTok.value > maxCount) {
        maxCount = countTok.value;
      }
    }
  }
  return maxCount;
}

/**
 * Inspect a PDF Buffer for deterministic ADA Title II / ISO 14289-1 (PDF/UA)
 * structural accessibility signals. Runs 100% locally with zero dependencies.
 *
 * Metadata and structural signals are strictly scoped to the Document Catalog,
 * Trailer Info dictionary, and Catalog-linked XMP Metadata stream (never whole-file
 * scans that could misread bookmark /Outlines titles or unrelated object keys).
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
  const { objects: topObjects, spans: objectSpans } = parseIndirectObjects(buf, rawText);
  const budget = { remaining: MAX_DOC_INFLATE_BYTES };

  // Build object table by objNum; later definitions override earlier ones (incremental updates).
  const objectsByNum = new Map();
  for (const obj of topObjects) {
    objectsByNum.set(obj.objNum, obj);
  }

  // Merge trailers and /Type /XRef streams in file order (incremental updates win).
  const trailerDict = parseMergedTrailer(rawText, topObjects, objectSpans);

  // Encryption check strictly from trailer /Encrypt (never whole-file string search).
  const encryptTok = trailerDict.get('Encrypt');
  const encrypted = Boolean(encryptTok && !isNullToken(encryptTok));
  let encryptMetadata = true;
  if (encrypted) {
    const encryptDict = resolveDictEntries(encryptTok, objectsByNum);
    const encMetaVal = resolveBooleanValue(encryptDict?.get('EncryptMetadata'), objectsByNum);
    if (encMetaVal === false) {
      encryptMetadata = false;
    }
  }

  // Expand uncompressed/FlateDecode PDF 1.5+ Object Streams (/Type /ObjStm) into objectsByNum.
  // For encrypted PDFs or unsupported stream filters, skip honestly without falling back
  // to whole-file text search so encrypted/unreadable streams never trigger false passes.
  if (!encrypted) {
    for (const obj of topObjects) {
      if (obj.dictEntries?.get('Type')?.name === 'ObjStm' && obj.streamBytes) {
        const parsed = parseCompressedObjectStream(obj, budget, objectsByNum);
        if (parsed.ok) {
          for (const innerObj of parsed.objects) {
            const existing = objectsByNum.get(innerObj.objNum);
            if (!existing || existing.offset <= innerObj.offset) {
              objectsByNum.set(innerObj.objNum, innerObj);
            }
          }
        }
      }
    }
  }

  // Locate Document Catalog via trailer /Root; fallback only to an explicit /Type /Catalog object
  // when a truncated/damaged PDF lacks a readable trailer or XRef stream.
  let catalogDict = null;
  const rootTok = trailerDict.get('Root');
  if (rootTok && !isNullToken(rootTok)) {
    catalogDict = resolveDictEntries(rootTok, objectsByNum);
  }
  if (!catalogDict) {
    let fallbackCatalog = null;
    for (const obj of objectsByNum.values()) {
      if (obj.dictEntries?.get('Type')?.name === 'Catalog') {
        if (!fallbackCatalog || obj.offset >= fallbackCatalog.offset) {
          fallbackCatalog = obj;
        }
      }
    }
    if (fallbackCatalog) {
      catalogDict = fallbackCatalog.dictEntries;
    }
  }

  // Locate Info dictionary strictly via trailer /Info (never scan arbitrary /Title dicts).
  let infoDict = null;
  const infoTok = trailerDict.get('Info');
  if (infoTok && !isNullToken(infoTok)) {
    infoDict = resolveDictEntries(infoTok, objectsByNum);
  }

  // Page count from deduplicated object table (with /Pages /Count fallback)
  const pageCount = countPages(objectsByNum, catalogDict);

  // Document-level XMP metadata strictly from Document Catalog /Metadata stream.
  let xmp = { title: null, lang: null, hasPdfUaIdentifier: false };
  const metadataTok = catalogDict?.get('Metadata');
  if (metadataTok && metadataTok.type === 'ref' && (!encrypted || encryptMetadata === false)) {
    const metaObj = objectsByNum.get(metadataTok.objNum);
    if (metaObj?.streamBytes) {
      const decoded = decodeObjectStream(metaObj, budget, objectsByNum);
      if (decoded) {
        xmp = extractXmpMetadata(decoded.toString('utf8'));
      }
    }
  }

  // Structural & metadata signals strictly from Document Catalog, Info dict, and Catalog XMP.
  // 1. Tag tree (/StructTreeRoot on Document Catalog)
  let hasStructTreeRoot = false;
  const structTreeTok = catalogDict?.get('StructTreeRoot');
  if (structTreeTok && !isNullToken(structTreeTok)) {
    if (structTreeTok.type === 'dict') {
      hasStructTreeRoot = true;
    } else if (structTreeTok.type === 'ref') {
      const resolvedStructTree = resolveDictEntries(structTreeTok, objectsByNum);
      hasStructTreeRoot = Boolean(resolvedStructTree);
    }
  }

  // 2. Marked flag (/MarkInfo -> /Marked true on Document Catalog, inline or indirect)
  let hasMarkInfo = false;
  let isMarkedTrue = false;
  const markInfoTok = catalogDict?.get('MarkInfo');
  if (markInfoTok && !isNullToken(markInfoTok)) {
    const markInfoDict = resolveDictEntries(markInfoTok, objectsByNum);
    if (markInfoDict) {
      hasMarkInfo = true;
      isMarkedTrue = resolveBooleanValue(markInfoDict.get('Marked'), objectsByNum) === true;
    }
  }

  // 3. DisplayDocTitle (/ViewerPreferences -> /DisplayDocTitle true on Document Catalog)
  let displayDocTitle = false;
  const viewerPrefsTok = catalogDict?.get('ViewerPreferences');
  if (viewerPrefsTok && !isNullToken(viewerPrefsTok)) {
    const viewerPrefsDict = resolveDictEntries(viewerPrefsTok, objectsByNum);
    if (viewerPrefsDict) {
      displayDocTitle = resolveBooleanValue(viewerPrefsDict.get('DisplayDocTitle'), objectsByNum) === true;
    }
  }

  // 4. Document Title (trailer /Info /Title -> Catalog /Metadata XMP <dc:title>)
  // Encrypted PDF strings are encrypted under Standard Security Handler; do not trust
  // undecrypted string bytes as valid document title or language.
  const infoTitle = !encrypted && infoDict ? resolveStringValue(infoDict.get('Title'), objectsByNum) : null;
  const title = infoTitle || xmp.title || null;
  const hasTitle = Boolean(title && title.trim().length > 0);

  // 5. Document Language (Document Catalog /Lang -> Catalog /Metadata XMP dc:language / xml:lang)
  const catalogLang = !encrypted && catalogDict ? resolveStringValue(catalogDict.get('Lang'), objectsByNum) : null;
  const lang = catalogLang || xmp.lang || null;
  const hasLang = Boolean(lang && lang.trim().length > 0);

  // Text layer vs scanned image inspection
  let extractedCharCount = 0;
  let imageObjectCount = 0;
  let inspectedStreams = 0;

  if (!encrypted) {
    for (const obj of objectsByNum.values()) {
      const subtype = obj.dictEntries?.get('Subtype')?.name;
      if (subtype === 'Image') {
        imageObjectCount += 1;
        continue;
      }
      if (!obj.streamBytes) continue;
      const objType = obj.dictEntries?.get('Type')?.name;
      if (objType === 'ObjStm' || objType === 'XRef' || objType === 'Metadata') continue;
      if (subtype === 'Type1C' || subtype === 'CIDFontType0C' || subtype === 'OpenType') continue;
      if (inspectedStreams >= MAX_STREAMS_TO_INSPECT) break;
      inspectedStreams += 1;

      const decoded = decodeObjectStream(obj, budget, objectsByNum);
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
