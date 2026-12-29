import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';

import { inspectPdfBuffer } from '../src/pdf-inspector.js';
import { assertSafeUrl, isPrivateIp, scanTarget } from '../src/crawler.js';
import { formatCsv, formatMarkdown, sanitizeCsvCell } from '../src/reporter.js';
import { buildTestPdf } from './fixtures.js';

const CLI_PATH = path.resolve(import.meta.dirname, '..', 'bin', 'cli.js');

test('inspectPdfBuffer detects tagged digital PDFs passing basic structural signals', () => {
  const buf = buildTestPdf({
    title: '2026 Stormwater Permit Guide',
    lang: 'en-US',
    tagged: true,
    marked: true,
    displayDocTitle: true,
    compress: true,
    pages: ['Page 1: Municipal Stormwater Permitting Procedures', 'Page 2: Fee Schedule']
  });

  const res = inspectPdfBuffer(buf, { name: 'stormwater-guide.pdf' });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'PASS_BASIC_SIGNALS');
  assert.equal(res.pageCount, 2);
  assert.equal(res.signals.hasTextLayer, true);
  assert.equal(res.signals.isLikelyScanned, false);
  assert.equal(res.signals.hasStructTreeRoot, true);
  assert.equal(res.signals.isMarkedTrue, true);
  assert.equal(res.signals.title, '2026 Stormwater Permit Guide');
  assert.equal(res.signals.lang, 'en-US');
  assert.equal(res.signals.displayDocTitle, true);
  assert.equal(res.issues.length, 0);
  assert.deepEqual(res.estimatedRemediationUsd, { low: 0, high: 0 });
});

test('inspectPdfBuffer flags untagged FlateDecode digital PDFs as UNSTRUCTURED_DIGITAL', () => {
  const buf = buildTestPdf({
    compress: true,
    pages: ['Board of Education Policy 4012: Student Transportation Guidelines']
  });

  const res = inspectPdfBuffer(buf, { name: 'policy-4012.pdf' });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'UNSTRUCTURED_DIGITAL');
  assert.equal(res.signals.hasTextLayer, true);
  assert.equal(res.signals.hasStructTreeRoot, false);
  assert.equal(res.signals.hasTitle, false);
  assert.equal(res.signals.hasLang, false);
  assert.deepEqual(res.estimatedRemediationUsd, { low: 5, high: 25 });
});

test('inspectPdfBuffer flags scanned image-only PDFs and encrypted PDFs as SCANNED_OR_LOCKED', () => {
  const scannedBuf = buildTestPdf({
    scanned: true,
    pages: ['', '', '']
  });
  const scanned = inspectPdfBuffer(scannedBuf, { name: 'scanned-ordinance-1998.pdf' });
  assert.equal(scanned.status, 'SCANNED_OR_LOCKED');
  assert.equal(scanned.pageCount, 3);
  assert.equal(scanned.signals.hasTextLayer, false);
  assert.equal(scanned.signals.isLikelyScanned, true);
  assert.equal(scanned.signals.imageObjectCount, 1);
  assert.deepEqual(scanned.estimatedRemediationUsd, { low: 15, high: 75 });

  const encBuf = buildTestPdf({
    encrypted: true,
    title: 'Protected Budget',
    pages: ['Locked content']
  });
  const encrypted = inspectPdfBuffer(encBuf, { name: 'locked-budget.pdf' });
  assert.equal(encrypted.status, 'SCANNED_OR_LOCKED');
  assert.equal(encrypted.signals.encrypted, true);
});

test('inspectPdfBuffer rejects non-PDF or empty input cleanly', () => {
  const empty = inspectPdfBuffer(Buffer.alloc(0), { name: 'empty.pdf' });
  assert.equal(empty.ok, false);
  assert.equal(empty.status, 'ERROR');

  const html = inspectPdfBuffer(Buffer.from('<html>Not a PDF</html>'), { name: 'fake.pdf' });
  assert.equal(html.ok, false);
  assert.equal(html.status, 'ERROR');
  assert.match(html.issues[0], /Invalid PDF header/i);
});

test('inspectPdfBuffer handles literal strings containing ">> stream" without mis-slicing dictionaries', () => {
  const buf = buildTestPdf({
    title: 'Budget >> stream\nOverview',
    lang: 'en-US',
    tagged: true,
    marked: true,
    compress: true,
    pages: ['Clean Municipal Budget Text Content']
  });
  const res = inspectPdfBuffer(buf, { name: 'tricky-dict.pdf' });
  assert.equal(res.status, 'PASS_BASIC_SIGNALS');
  assert.equal(res.signals.hasTextLayer, true);
  assert.equal(res.signals.hasStructTreeRoot, true);
});

test('SSRF guard rejects loopback and private IP targets by default', async () => {
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('10.0.0.5'), true);
  assert.equal(isPrivateIp('192.168.1.10'), true);
  assert.equal(isPrivateIp('169.254.169.254'), true);
  assert.equal(isPrivateIp('::1'), true);
  assert.equal(isPrivateIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateIp('93.184.216.34'), false);

  await assert.rejects(assertSafeUrl('http://127.0.0.1:8080/sitemap.xml'), /Blocked private\/loopback IP/);
  await assert.rejects(assertSafeUrl('http://localhost/sitemap.xml'), /Blocked local\/private hostname/);
  await assert.rejects(assertSafeUrl('file:///etc/passwd'), /Unsupported URL protocol/);
});

test('CSV export neutralizes spreadsheet formula injection prefixes', () => {
  assert.equal(sanitizeCsvCell('=HYPERLINK("https://evil.test")'), '"\'=HYPERLINK(""https://evil.test"")"');
  assert.equal(sanitizeCsvCell('+cmd|calc'), "'+cmd|calc");
  assert.equal(sanitizeCsvCell('-2+3'), "'-2+3");
  assert.equal(sanitizeCsvCell('@SUM(A1:A2)'), "'@SUM(A1:A2)");
  assert.equal(sanitizeCsvCell('City Budget 2026'), 'City Budget 2026');
});

test('scanTarget discovers PDFs across robots.txt, nested sitemapindex, and HTML pages against a real local HTTP server', async () => {
  const taggedPdf = buildTestPdf({
    title: 'Accessible Public Notice',
    lang: 'en',
    tagged: true,
    marked: true,
    pages: ['Official City Public Notice']
  });
  const untaggedPdf = buildTestPdf({
    compress: true,
    pages: ['Untagged Zoning Map Packet Page 1', 'Untagged Zoning Map Packet Page 2']
  });
  const scannedPdf = buildTestPdf({
    scanned: true,
    pages: ['']
  });

  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    const base = `http://127.0.0.1:${server.address().port}`;
    if (url === '/robots.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`User-agent: *\nSitemap: ${base}/sitemap-index.xml\n`);
    } else if (url === '/sitemap-index.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(
        `<?xml version="1.0"?><sitemapindex><sitemap><loc>${base}/sitemap-docs.xml</loc></sitemap></sitemapindex>`
      );
    } else if (url === '/sitemap-docs.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(
        `<?xml version="1.0"?><urlset>` +
          `<url><loc>${base}/files/accessible-notice.pdf</loc></url>` +
          `<url><loc>${base}/agendas/</loc></url>` +
          `</urlset>`
      );
    } else if (url === '/agendas/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        `<html><body>` +
          `<a href="/files/zoning-packet.pdf">Zoning Packet</a>` +
          `<a href="/files/scanned-minutes-2019.pdf">2019 Minutes</a>` +
          `</body></html>`
      );
    } else if (url === '/files/accessible-notice.pdf') {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': String(taggedPdf.length) });
      res.end(req.method === 'HEAD' ? undefined : taggedPdf);
    } else if (url === '/files/zoning-packet.pdf') {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': String(untaggedPdf.length) });
      res.end(req.method === 'HEAD' ? undefined : untaggedPdf);
    } else if (url === '/files/scanned-minutes-2019.pdf') {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': String(scannedPdf.length) });
      res.end(req.method === 'HEAD' ? undefined : scannedPdf);
    } else {
      res.writeHead(404);
      res.end('Not Found');
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;

  try {
    // Blocked without --allow-private-network
    await assert.rejects(scanTarget(baseUrl), /Blocked private\/loopback IP/);

    // Succeeds with allowPrivateNetwork: true
    const report = await scanTarget(baseUrl, {
      allowPrivateNetwork: true,
      inspectLimit: 10
    });

    assert.equal(report.stats.totalPdfsFound, 3);
    assert.equal(report.stats.inspectedCount, 3);
    assert.equal(report.stats.passBasicSignals, 1);
    assert.equal(report.stats.unstructuredDigital, 1);
    assert.equal(report.stats.scannedOrLocked, 1);
    assert.equal(report.stats.totalInspectedPages, 4);
    assert.deepEqual(report.stats.estimatedRemediationUsd, { low: 15, high: 75 });

    const md = formatMarkdown(report);
    assert.match(md, /# ADA Title II PDF Accessibility Pre-Check Report/);
    assert.match(md, /SCANNED_OR_LOCKED/);
    assert.match(md, /UNSTRUCTURED_DIGITAL/);
    assert.match(md, /PASS_BASIC_SIGNALS/);

    const csv = formatCsv(report);
    assert.match(csv, /^source,http_status,size_bytes,pages,audit_status,/);
    assert.match(csv, /zoning-packet\.pdf/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('CLI end-to-end: --version, local directory audit, --format csv/md, --out, and --fail-on-issues', () => {
  const versionOut = execFileSync(process.execPath, [CLI_PATH, '--version'], { encoding: 'utf8' }).trim();
  assert.equal(versionOut, '1.0.0');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ada-cli-test-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'good.pdf'),
      buildTestPdf({
        title: '=FormulaTitleTest',
        lang: 'en-US',
        tagged: true,
        marked: true,
        pages: ['Accessible Council Resolution']
      })
    );
    fs.writeFileSync(
      path.join(tmpDir, 'scan.pdf'),
      buildTestPdf({ scanned: true, pages: [''] })
    );

    const csvOutPath = path.join(tmpDir, 'report.csv');
    let exitCode = 0;
    try {
      execFileSync(
        process.execPath,
        [CLI_PATH, 'audit', tmpDir, '--format', 'csv', '--out', csvOutPath, '--fail-on-issues'],
        { encoding: 'utf8' }
      );
    } catch (err) {
      exitCode = err.status;
    }
    assert.equal(exitCode, 2, '--fail-on-issues should exit with code 2 when issues exist');

    const csv = fs.readFileSync(csvOutPath, 'utf8');
    assert.match(csv, /good\.pdf/);
    assert.match(csv, /scan\.pdf/);
    assert.match(csv, /'=FormulaTitleTest/, 'Formula-prefixed PDF title must be sanitized in CSV');

    const jsonOut = execFileSync(
      process.execPath,
      [CLI_PATH, 'audit', path.join(tmpDir, 'good.pdf'), '--format', 'json'],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.stats.passBasicSignals, 1);
    assert.equal(parsed.stats.scannedOrLocked, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
