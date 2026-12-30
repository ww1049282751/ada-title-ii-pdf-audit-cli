import { deflateSync } from 'node:zlib';

function escapePdfLiteral(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

export function encodeUtf16BeHex(str) {
  const bytes = [0xfe, 0xff];
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    bytes.push((code >> 8) & 0xff, code & 0xff);
  }
  return bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join('');
}

function buildXmpStreamBody(xmpXml, compress = false) {
  const raw = Buffer.from(xmpXml, 'utf8');
  const payload = compress ? deflateSync(raw) : raw;
  const filterPart = compress ? '/Filter /FlateDecode ' : '';
  return Buffer.concat([
    Buffer.from(
      `<< /Type /Metadata /Subtype /XML ${filterPart}/Length ${payload.length} >>\nstream\n`,
      'latin1'
    ),
    payload,
    Buffer.from('\nendstream', 'latin1')
  ]);
}

/**
 * Programmatically generate real binary PDF buffers for deterministic offline tests.
 */
export function buildTestPdf({
  title = null,
  titleHex = null,
  indirectTitle = false,
  lang = null,
  tagged = false,
  marked = false,
  markedFalse = false,
  indirectMarkInfo = false,
  displayDocTitle = false,
  encrypted = false,
  encryptMetadata = true,
  compress = false,
  scanned = false,
  bookmarks = [],
  inlineBookmarkTitle = null,
  xmp = null,
  compressXmp = false,
  unlinkedXmp = null,
  decoyObjects = [],
  omitTrailer = false,
  pages = ['City Council Regular Meeting Agenda — Public Hearing Notice']
} = {}) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  // Reserve obj 1 (Catalog) and obj 2 (Pages)
  objects.push(null);
  objects.push(null);

  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let structTreeId = null;
  if (tagged) {
    structTreeId = addObj('<< /Type /StructTreeRoot /K [] >>');
  }

  let markInfoId = null;
  if (indirectMarkInfo && (marked || markedFalse)) {
    markInfoId = addObj(`<< /Marked ${marked ? 'true' : 'false'} >>`);
  }

  let imageId = null;
  if (scanned) {
    const fakeImg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    imageId = addObj(
      Buffer.concat([
        Buffer.from(
          `<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${fakeImg.length} >>\nstream\n`,
          'latin1'
        ),
        fakeImg,
        Buffer.from('\nendstream', 'latin1')
      ])
    );
  }

  const pageIds = [];
  for (const pageText of pages) {
    let streamText;
    if (scanned) {
      streamText = 'q 612 0 0 792 0 0 cm /Im0 Do Q\n';
    } else {
      streamText = `BT /F1 12 Tf 72 720 Td (${escapePdfLiteral(pageText)}) Tj ET\n`;
    }
    const rawStream = Buffer.from(streamText, 'latin1');
    const finalStream = compress ? deflateSync(rawStream) : rawStream;
    const filterPart = compress ? '/Filter /FlateDecode ' : '';
    const contentId = addObj(
      Buffer.concat([
        Buffer.from(`<< ${filterPart}/Length ${finalStream.length} >>\nstream\n`, 'latin1'),
        finalStream,
        Buffer.from('\nendstream', 'latin1')
      ])
    );
    const xobjPart = scanned ? `/XObject << /Im0 ${imageId} 0 R >> ` : '';
    const pageId = addObj(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> ${xobjPart}>> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  let outlinesId = null;
  if (bookmarks.length > 0) {
    outlinesId = addObj(null); // placeholder
    const itemIds = bookmarks.map((bmTitle) =>
      addObj(`<< /Title (${escapePdfLiteral(bmTitle)}) /Parent ${outlinesId} 0 R /Dest [${pageIds[0]} 0 R /Fit] >>`)
    );
    objects[outlinesId - 1] = `<< /Type /Outlines /First ${itemIds[0]} 0 R /Last ${itemIds[itemIds.length - 1]} 0 R /Count ${itemIds.length} >>`;
  }

  let metadataId = null;
  if (xmp) {
    metadataId = addObj(buildXmpStreamBody(xmp, compressXmp));
  }

  if (unlinkedXmp) {
    addObj(buildXmpStreamBody(unlinkedXmp, false));
  }

  for (const decoy of decoyObjects) {
    addObj(decoy);
  }

  let infoId = null;
  if (title !== null || titleHex !== null) {
    let titleExpr;
    if (titleHex !== null) {
      titleExpr = `<${titleHex}>`;
    } else if (indirectTitle) {
      const titleStrId = addObj(`(${escapePdfLiteral(title)})`);
      titleExpr = `${titleStrId} 0 R`;
    } else {
      titleExpr = `(${escapePdfLiteral(title)})`;
    }
    infoId = addObj(`<< /Title ${titleExpr} /Producer (ada-title-ii-pdf-audit-cli test fixture) >>`);
  }

  let encryptId = null;
  if (encrypted) {
    const metaFlag = encryptMetadata === false ? ' /EncryptMetadata false' : '';
    encryptId = addObj(`<< /Filter /Standard /V 4 /R 4 /Length 128 /P -4${metaFlag} >>`);
  }

  const catalogParts = ['/Type /Catalog', '/Pages 2 0 R'];
  if (lang) catalogParts.push(`/Lang (${escapePdfLiteral(lang)})`);
  if (structTreeId) catalogParts.push(`/StructTreeRoot ${structTreeId} 0 R`);
  if (markInfoId) {
    catalogParts.push(`/MarkInfo ${markInfoId} 0 R`);
  } else if (marked) {
    catalogParts.push('/MarkInfo << /Marked true >>');
  } else if (markedFalse) {
    catalogParts.push('/MarkInfo << /Marked false >>');
  }
  if (displayDocTitle) catalogParts.push('/ViewerPreferences << /DisplayDocTitle true >>');
  if (outlinesId) {
    catalogParts.push(`/Outlines ${outlinesId} 0 R`);
  } else if (inlineBookmarkTitle) {
    catalogParts.push(`/Outlines << /Type /Outlines /First << /Title (${escapePdfLiteral(inlineBookmarkTitle)}) >> >>`);
  }
  if (metadataId) catalogParts.push(`/Metadata ${metadataId} 0 R`);

  objects[0] = `<< ${catalogParts.join(' ')} >>`;
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  const chunks = [Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  const offsets = [0];
  let byteOffset = chunks[0].length;

  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(byteOffset);
    const header = Buffer.from(`${i + 1} 0 obj\n`, 'latin1');
    const body = Buffer.isBuffer(objects[i]) ? objects[i] : Buffer.from(objects[i], 'latin1');
    const footer = Buffer.from('\nendobj\n', 'latin1');
    chunks.push(header, body, footer);
    byteOffset += header.length + body.length + footer.length;
  }

  if (!omitTrailer) {
    const xrefOffset = byteOffset;
    let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objects.length; i += 1) {
      xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    const trailerParts = [`/Size ${objects.length + 1}`, '/Root 1 0 R'];
    if (infoId) trailerParts.push(`/Info ${infoId} 0 R`);
    if (encryptId) trailerParts.push(`/Encrypt ${encryptId} 0 R`);
    xref += `trailer\n<< ${trailerParts.join(' ')} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    chunks.push(Buffer.from(xref, 'latin1'));
  } else {
    chunks.push(Buffer.from('%%EOF\n', 'latin1'));
  }

  return Buffer.concat(chunks);
}

/**
 * Append a realistic incremental update section to an existing PDF buffer.
 */
export function appendIncrementalUpdate(basePdfBuf, updatedObjects, trailerEntries) {
  const chunks = [basePdfBuf];
  let byteOffset = basePdfBuf.length;
  const offsets = new Map();

  for (const { objNum, body } of updatedObjects) {
    offsets.set(objNum, byteOffset);
    const header = Buffer.from(`${objNum} 0 obj\n`, 'latin1');
    const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1');
    const footer = Buffer.from('\nendobj\n', 'latin1');
    chunks.push(header, bodyBuf, footer);
    byteOffset += header.length + bodyBuf.length + footer.length;
  }

  const xrefOffset = byteOffset;
  let xref = 'xref\n';
  for (const [objNum, off] of offsets.entries()) {
    xref += `${objNum} 1\n${String(off).padStart(10, '0')} 00000 n \n`;
  }
  const trailerBody = Object.entries(trailerEntries)
    .map(([k, v]) => `/${k} ${v}`)
    .join(' ');
  xref += `trailer\n<< ${trailerBody} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));

  return Buffer.concat(chunks);
}

/**
 * Build a PDF 1.5+ document with a compressed Object Stream (/Type /ObjStm)
 * and Cross-Reference Stream (/Type /XRef) instead of a traditional `trailer`.
 */
export function buildXrefStreamObjStmPdf({
  title = null,
  lang = 'en-US',
  tagged = true,
  marked = true,
  bookmarkTitle = 'Bookmark Chapter 1',
  objStmFilter = 'FlateDecode',
  pageText = 'PDF 1.5 Compressed Object Stream Policy Document'
} = {}) {
  const chunks = [Buffer.from('%PDF-1.5\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  let byteOffset = chunks[0].length;

  const pushObj = (num, body) => {
    const header = Buffer.from(`${num} 0 obj\n`, 'latin1');
    const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1');
    const footer = Buffer.from('\nendobj\n', 'latin1');
    chunks.push(header, bodyBuf, footer);
    byteOffset += header.length + bodyBuf.length + footer.length;
  };

  // Obj 2: Pages, Obj 3: Font, Obj 4: Content stream, Obj 5: Page, Obj 6: Bookmark (uncompressed)
  pushObj(2, '<< /Type /Pages /Kids [5 0 R] /Count 1 >>');
  pushObj(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  const rawContent = Buffer.from(`BT /F1 12 Tf 72 720 Td (${escapePdfLiteral(pageText)}) Tj ET\n`, 'latin1');
  const compressedContent = deflateSync(rawContent);
  pushObj(
    4,
    Buffer.concat([
      Buffer.from(`<< /Filter /FlateDecode /Length ${compressedContent.length} >>\nstream\n`, 'latin1'),
      compressedContent,
      Buffer.from('\nendstream', 'latin1')
    ])
  );
  pushObj(
    5,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>'
  );
  pushObj(
    6,
    `<< /Type /Outlines /First << /Title (${escapePdfLiteral(bookmarkTitle)}) >> >>`
  );

  // Compressed objects inside ObjStm (Obj 10):
  // Obj 1: Catalog, Obj 7: StructTreeRoot, Obj 8: MarkInfo, Obj 9: Info
  const innerEntries = [];
  const catalogParts = ['/Type /Catalog', '/Pages 2 0 R', '/Outlines 6 0 R'];
  if (lang) catalogParts.push(`/Lang (${escapePdfLiteral(lang)})`);
  if (tagged) catalogParts.push('/StructTreeRoot 7 0 R');
  if (marked) catalogParts.push('/MarkInfo 8 0 R');

  innerEntries.push({ objNum: 1, text: `<< ${catalogParts.join(' ')} >>` });
  if (tagged) innerEntries.push({ objNum: 7, text: '<< /Type /StructTreeRoot /K [] >>' });
  if (marked) innerEntries.push({ objNum: 8, text: '<< /Marked true >>' });
  if (title !== null) {
    innerEntries.push({ objNum: 9, text: `<< /Title (${escapePdfLiteral(title)}) >>` });
  }

  let bodyStr = '';
  const headerPairs = [];
  for (const entry of innerEntries) {
    headerPairs.push(`${entry.objNum} ${bodyStr.length}`);
    bodyStr += `${entry.text}\n`;
  }
  const headerStr = `${headerPairs.join(' ')}\n`;
  const rawObjStm = Buffer.from(headerStr + bodyStr, 'latin1');
  const payloadObjStm = objStmFilter === 'FlateDecode' ? deflateSync(rawObjStm) : rawObjStm;
  pushObj(
    10,
    Buffer.concat([
      Buffer.from(
        `<< /Type /ObjStm /N ${innerEntries.length} /First ${headerStr.length} /Filter /${objStmFilter} /Length ${payloadObjStm.length} >>\nstream\n`,
        'latin1'
      ),
      payloadObjStm,
      Buffer.from('\nendstream', 'latin1')
    ])
  );

  // Obj 11: Cross-Reference Stream (/Type /XRef) acting as the trailer (no `trailer` keyword)
  const xrefOffset = byteOffset;
  const xrefPayload = Buffer.from([0x00, 0x00, 0x00]);
  const infoPart = title !== null ? ' /Info 9 0 R' : '';
  pushObj(
    11,
    Buffer.concat([
      Buffer.from(
        `<< /Type /XRef /Size 12 /W [1 1 1] /Root 1 0 R${infoPart} /Length ${xrefPayload.length} >>\nstream\n`,
        'latin1'
      ),
      xrefPayload,
      Buffer.from('\nendstream', 'latin1')
    ])
  );

  chunks.push(Buffer.from(`startxref\n${xrefOffset}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(chunks);
}
