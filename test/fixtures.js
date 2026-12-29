import { deflateSync } from 'node:zlib';

function escapePdfLiteral(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Programmatically generate real binary PDF buffers for deterministic offline tests.
 */
export function buildTestPdf({
  title = null,
  lang = null,
  tagged = false,
  marked = false,
  displayDocTitle = false,
  encrypted = false,
  compress = false,
  scanned = false,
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

  let infoId = null;
  if (title) {
    infoId = addObj(`<< /Title (${escapePdfLiteral(title)}) /Producer (ada-title-ii-pdf-audit-cli test fixture) >>`);
  }

  let encryptId = null;
  if (encrypted) {
    encryptId = addObj('<< /Filter /Standard /V 2 /R 3 /Length 128 /P -4 >>');
  }

  const catalogParts = ['/Type /Catalog', '/Pages 2 0 R'];
  if (lang) catalogParts.push(`/Lang (${escapePdfLiteral(lang)})`);
  if (structTreeId) catalogParts.push(`/StructTreeRoot ${structTreeId} 0 R`);
  if (marked) catalogParts.push('/MarkInfo << /Marked true >>');
  if (displayDocTitle) catalogParts.push('/ViewerPreferences << /DisplayDocTitle true >>');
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

  return Buffer.concat(chunks);
}
