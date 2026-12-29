#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DEFAULT_MAX_PDF_BYTES, inspectPdfBuffer } from '../src/pdf-inspector.js';
import { scanTarget } from '../src/crawler.js';
import { formatReport } from '../src/reporter.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');

const HELP_TEXT = `ada-title-ii-pdf-audit-cli v${pkg.version}
Discover PDFs across a public website or sitemap.xml and run 100% local
ADA Title II / ISO 14289-1 (PDF/UA) structural accessibility pre-checks.

Usage:
  ada-pdf-audit scan <url-or-sitemap> [options]
  ada-pdf-audit audit <pdf-file-or-directory> [options]
  ada-pdf-audit <url-or-local-path> [options]

Options:
  --format <summary|md|csv|json>  Output format (default: summary)
  --out <file>                    Write report to file instead of stdout
  --inspect <N|all>               Remote PDFs to download & inspect during scan (default: 5; 0 = inventory only)
  --sitemap-file <path>           Read a local sitemap.xml file instead of fetching remotely
  --max-pages <N>                 Max same-origin HTML pages to crawl for PDF links (default: 25)
  --max-pdfs <N>                  Max unique PDF URLs to inventory (default: 500)
  --max-pdf-bytes <bytes>         Max bytes per PDF read/download (default: 26214400 = 25 MB)
  --concurrency <N>               Parallel HTTP requests, 1..10 (default: 4)
  --timeout <ms>                  Per-request HTTP timeout in ms (default: 15000)
  --allow-private-network         Allow localhost/private IPs during scan (blocked by default)
  --fail-on-issues                Exit with code 2 if any audited PDF has structural issues
  -v, --version                   Print version and exit
  -h, --help                      Show this help message

Examples:
  npx -y github:ww1049282751/ada-title-ii-pdf-audit-cli https://example.gov/sitemap.xml --format md
  npx -y github:ww1049282751/ada-title-ii-pdf-audit-cli audit ./public-pdfs --format csv --out audit.csv
`;

function parseIntFlag(flagName, value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid value for ${flagName}: "${value}" (expected integer between ${min} and ${max}).`);
  }
  return n;
}

export function parseArgs(argv) {
  const opts = {
    command: null,
    target: null,
    format: 'summary',
    out: null,
    inspectLimit: 5,
    sitemapFile: null,
    maxPages: 25,
    maxPdfs: 500,
    maxPdfBytes: DEFAULT_MAX_PDF_BYTES,
    concurrency: 4,
    timeoutMs: 15000,
    allowPrivateNetwork: false,
    failOnIssues: false,
    help: false,
    version: false
  };

  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '-v' || arg === '--version') {
      opts.version = true;
    } else if (arg === '--allow-private-network') {
      opts.allowPrivateNetwork = true;
    } else if (arg === '--fail-on-issues') {
      opts.failOnIssues = true;
    } else if (arg === '--format') {
      opts.format = argv[++i];
      if (!opts.format) throw new Error('Missing value for --format');
    } else if (arg === '--out') {
      opts.out = argv[++i];
      if (!opts.out) throw new Error('Missing value for --out');
    } else if (arg === '--sitemap-file') {
      opts.sitemapFile = argv[++i];
      if (!opts.sitemapFile) throw new Error('Missing value for --sitemap-file');
    } else if (arg === '--inspect') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --inspect');
      opts.inspectLimit = val.toLowerCase() === 'all' ? Infinity : parseIntFlag('--inspect', val, 0, 5000);
    } else if (arg === '--max-pages') {
      opts.maxPages = parseIntFlag('--max-pages', argv[++i], 0, 2000);
    } else if (arg === '--max-pdfs') {
      opts.maxPdfs = parseIntFlag('--max-pdfs', argv[++i], 1, 10000);
    } else if (arg === '--max-pdf-bytes') {
      opts.maxPdfBytes = parseIntFlag('--max-pdf-bytes', argv[++i], 1024, 250 * 1024 * 1024);
    } else if (arg === '--concurrency') {
      opts.concurrency = parseIntFlag('--concurrency', argv[++i], 1, 10);
    } else if (arg === '--timeout') {
      opts.timeoutMs = parseIntFlag('--timeout', argv[++i], 500, 120000);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  if (positionals.length > 0) {
    if (positionals[0] === 'scan' || positionals[0] === 'audit') {
      opts.command = positionals[0];
      opts.target = positionals[1] || null;
    } else {
      opts.target = positionals[0];
      if (/^https?:\/\//i.test(opts.target)) {
        opts.command = 'scan';
      } else if (/\.xml$/i.test(opts.target)) {
        opts.command = 'scan';
        opts.sitemapFile = opts.target;
      } else {
        opts.command = 'audit';
      }
    }
  } else if (opts.sitemapFile) {
    opts.command = 'scan';
    opts.target = opts.sitemapFile;
  }

  return opts;
}

function collectLocalPdfs(targetPath) {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Path not found: ${targetPath}`);
  }
  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    return [resolved];
  }
  const files = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.pdf$/i.test(entry.name)) {
        files.push(full);
      }
    }
  };
  walk(resolved);
  return files;
}

function auditLocalTarget(targetPath, maxPdfBytes) {
  const files = collectLocalPdfs(targetPath);
  const baseDir = fs.statSync(path.resolve(targetPath)).isDirectory()
    ? path.resolve(targetPath)
    : path.dirname(path.resolve(targetPath));

  const items = files.map((filePath) => {
    const rel = path.relative(baseDir, filePath).replace(/\\/g, '/') || path.basename(filePath);
    const stat = fs.statSync(filePath);
    if (stat.size > maxPdfBytes) {
      return {
        path: rel,
        name: path.basename(filePath),
        ok: false,
        status: 'ERROR',
        pdfVersion: null,
        fileSizeBytes: stat.size,
        pageCount: 0,
        signals: null,
        issues: [`File size (${stat.size} bytes) exceeds --max-pdf-bytes (${maxPdfBytes})`],
        estimatedRemediationUsd: { low: 0, high: 0 }
      };
    }
    const buf = fs.readFileSync(filePath);
    const res = inspectPdfBuffer(buf, { name: path.basename(filePath), maxBytes: maxPdfBytes });
    return { path: rel, ...res };
  });

  let totalBytes = 0;
  let totalPages = 0;
  let scannedOrLocked = 0;
  let unstructuredDigital = 0;
  let passBasicSignals = 0;
  let errors = 0;
  let estLowUsd = 0;
  let estHighUsd = 0;

  for (const item of items) {
    totalBytes += item.fileSizeBytes || 0;
    totalPages += item.pageCount || 0;
    estLowUsd += item.estimatedRemediationUsd?.low || 0;
    estHighUsd += item.estimatedRemediationUsd?.high || 0;
    if (item.status === 'SCANNED_OR_LOCKED') scannedOrLocked += 1;
    else if (item.status === 'UNSTRUCTURED_DIGITAL') unstructuredDigital += 1;
    else if (item.status === 'PASS_BASIC_SIGNALS') passBasicSignals += 1;
    else errors += 1;
  }

  return {
    mode: 'audit',
    target: targetPath,
    generatedAt: new Date().toISOString(),
    stats: {
      sitemapsRead: 0,
      pagesCrawled: 0,
      totalPdfsFound: items.length,
      totalKnownBytes: totalBytes,
      inspectedCount: items.length,
      totalInspectedPages: totalPages,
      scannedOrLocked,
      unstructuredDigital,
      passBasicSignals,
      errors,
      estimatedRemediationUsd: { low: estLowUsd, high: estHighUsd }
    },
    warnings: [],
    items
  };
}

export async function runCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);

  if (opts.version) {
    process.stdout.write(`${pkg.version}\n`);
    return 0;
  }
  if (opts.help || !opts.command) {
    process.stdout.write(HELP_TEXT);
    return opts.help ? 0 : 1;
  }

  let report;
  if (opts.command === 'audit') {
    if (!opts.target) {
      throw new Error('Missing target file or directory for "audit".');
    }
    report = auditLocalTarget(opts.target, opts.maxPdfBytes);
  } else {
    if (!opts.target && !opts.sitemapFile) {
      throw new Error('Missing URL or --sitemap-file for "scan".');
    }
    let sitemapXmlText = null;
    if (opts.sitemapFile) {
      sitemapXmlText = fs.readFileSync(path.resolve(opts.sitemapFile), 'utf8');
    }
    report = await scanTarget(opts.target || opts.sitemapFile, {
      sitemapXmlText,
      maxPages: opts.maxPages,
      maxPdfs: opts.maxPdfs,
      inspectLimit: opts.inspectLimit,
      maxPdfBytes: opts.maxPdfBytes,
      concurrency: opts.concurrency,
      timeoutMs: opts.timeoutMs,
      allowPrivateNetwork: opts.allowPrivateNetwork
    });
  }

  const output = formatReport(report, opts.format);
  if (opts.out) {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, output, 'utf8');
    process.stderr.write(`Wrote ${opts.format} report to ${outPath}\n`);
  } else {
    process.stdout.write(output);
  }

  if (opts.failOnIssues) {
    const issuesFound =
      report.stats.scannedOrLocked + report.stats.unstructuredDigital + report.stats.errors;
    if (issuesFound > 0) return 2;
  }
  return 0;
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirectRun) {
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exitCode = 1;
    });
}
