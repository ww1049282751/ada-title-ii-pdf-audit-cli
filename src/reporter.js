const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return 'unknown';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function sanitizeCsvCell(value) {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = FORMULA_PREFIX_RE.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function escapeMdCell(value) {
  const raw = value === null || value === undefined ? '' : String(value);
  return raw.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function yesNo(val) {
  if (val === null || val === undefined) return 'n/a';
  return val ? 'Yes' : 'No';
}

function statusBadge(status) {
  if (!status) return 'NOT_INSPECTED';
  return status;
}

function normalizeRows(report) {
  if (report.mode === 'audit') {
    return report.items.map((item) => ({
      source: item.path || item.name,
      httpStatus: 'local',
      sizeBytes: item.fileSizeBytes ?? null,
      pages: item.pageCount ?? null,
      status: item.status,
      textLayer: item.signals ? item.signals.hasTextLayer : null,
      structTree: item.signals ? item.signals.hasStructTreeRoot : null,
      marked: item.signals ? item.signals.isMarkedTrue : null,
      title: item.signals ? item.signals.title : null,
      lang: item.signals ? item.signals.lang : null,
      estLowUsd: item.estimatedRemediationUsd?.low ?? 0,
      estHighUsd: item.estimatedRemediationUsd?.high ?? 0,
      issues: (item.issues || []).join('; ')
    }));
  }

  return report.items.map((item) => {
    const ins = item.inspection;
    return {
      source: item.url,
      httpStatus: item.httpStatus ?? (item.probeError ? 'ERR' : 'n/a'),
      sizeBytes: item.contentLength ?? ins?.fileSizeBytes ?? null,
      pages: ins ? ins.pageCount : null,
      status: ins ? ins.status : 'INVENTORY_ONLY',
      textLayer: ins?.signals ? ins.signals.hasTextLayer : null,
      structTree: ins?.signals ? ins.signals.hasStructTreeRoot : null,
      marked: ins?.signals ? ins.signals.isMarkedTrue : null,
      title: ins?.signals ? ins.signals.title : null,
      lang: ins?.signals ? ins.signals.lang : null,
      estLowUsd: ins?.estimatedRemediationUsd?.low ?? 0,
      estHighUsd: ins?.estimatedRemediationUsd?.high ?? 0,
      issues: ins ? (ins.issues || []).join('; ') : item.probeError || ''
    };
  });
}

export function formatCsv(report) {
  const headers = [
    'source',
    'http_status',
    'size_bytes',
    'pages',
    'audit_status',
    'has_text_layer',
    'has_struct_tree_root',
    'is_marked_true',
    'doc_title',
    'doc_lang',
    'est_remediation_low_usd',
    'est_remediation_high_usd',
    'issues'
  ];
  const rows = normalizeRows(report);
  const lines = [headers.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.source,
        r.httpStatus,
        r.sizeBytes ?? '',
        r.pages ?? '',
        r.status,
        r.textLayer === null ? '' : String(r.textLayer),
        r.structTree === null ? '' : String(r.structTree),
        r.marked === null ? '' : String(r.marked),
        r.title ?? '',
        r.lang ?? '',
        r.estLowUsd,
        r.estHighUsd,
        r.issues
      ]
        .map(sanitizeCsvCell)
        .join(',')
    );
  }
  return `${lines.join('\n')}\n`;
}

export function formatMarkdown(report) {
  const rows = normalizeRows(report);
  const s = report.stats;
  const lines = [];

  lines.push('# ADA Title II PDF Accessibility Pre-Check Report');
  lines.push('');
  lines.push(`- **Target:** \`${report.target}\``);
  lines.push(`- **Mode:** \`${report.mode}\``);
  lines.push(`- **Generated:** ${report.generatedAt}`);
  lines.push(`- **Total PDFs Found:** ${s.totalPdfsFound} (${formatBytes(s.totalKnownBytes)})`);
  if (report.mode === 'scan') {
    lines.push(`- **Discovery Coverage:** ${s.sitemapsRead} sitemap(s), ${s.pagesCrawled} HTML page(s) crawled`);
  }
  lines.push(
    `- **Structural Pre-Checks Run:** ${s.inspectedCount} PDF(s), ${s.totalInspectedPages} page(s) total`
  );
  lines.push(
    `- **Triage Breakdown:** ${s.scannedOrLocked} Scanned/Locked | ${s.unstructuredDigital} Unstructured Digital | ${s.passBasicSignals} Pass Basic Signals | ${s.errors} Error`
  );
  if (s.estimatedRemediationUsd.high > 0) {
    lines.push(
      `- **Estimated Manual Remediation Exposure ($5–$25/page):** $${s.estimatedRemediationUsd.low.toLocaleString('en-US')} – $${s.estimatedRemediationUsd.high.toLocaleString('en-US')}`
    );
  }
  lines.push('');

  if (rows.length === 0) {
    lines.push('_No PDF files discovered for this target._');
    lines.push('');
  } else {
    lines.push('| Source | Size | Pages | Status | Text Layer | Tag Tree | Title | Lang | Key Findings |');
    lines.push('| :--- | ---: | ---: | :--- | :---: | :---: | :---: | :---: | :--- |');
    for (const r of rows) {
      lines.push(
        `| ${escapeMdCell(r.source)} | ${formatBytes(r.sizeBytes)} | ${r.pages ?? '—'} | ${statusBadge(r.status)} | ${yesNo(r.textLayer)} | ${yesNo(r.structTree)} | ${r.title ? 'Yes' : r.textLayer === null ? 'n/a' : 'No'} | ${r.lang ? escapeMdCell(r.lang) : r.textLayer === null ? 'n/a' : 'No'} | ${escapeMdCell(r.issues || '—')} |`
      );
    }
    lines.push('');
  }

  if (report.warnings && report.warnings.length > 0) {
    lines.push('## Warnings');
    lines.push('');
    for (const w of report.warnings) {
      lines.push(`- ${w}`);
    }
    lines.push('');
  }

  lines.push('> **Note:** Automated structural signals (`/StructTreeRoot`, `/Marked`, `/Title`, `/Lang`, text layer) help triage remediation workload and never guarantee ADA Title II or WCAG 2.1 AA legal compliance. Manual reading-order and screen-reader verification is still required.');
  lines.push('');
  return lines.join('\n');
}

export function formatSummary(report) {
  const rows = normalizeRows(report);
  const s = report.stats;
  const lines = [];

  lines.push('ADA Title II PDF Audit CLI — Structural Pre-Check Summary');
  lines.push('=========================================================');
  lines.push(`Target:       ${report.target}`);
  lines.push(`PDFs Found:   ${s.totalPdfsFound} (${formatBytes(s.totalKnownBytes)})`);
  if (report.mode === 'scan') {
    lines.push(`Crawl Scope:  ${s.sitemapsRead} sitemap(s), ${s.pagesCrawled} HTML page(s)`);
  }
  lines.push(
    `Inspected:    ${s.inspectedCount} PDF(s) (${s.totalInspectedPages} pages)`
  );
  lines.push(
    `Risk Buckets: ${s.scannedOrLocked} SCANNED_OR_LOCKED | ${s.unstructuredDigital} UNSTRUCTURED_DIGITAL | ${s.passBasicSignals} PASS_BASIC_SIGNALS | ${s.errors} ERROR`
  );
  if (s.estimatedRemediationUsd.high > 0) {
    lines.push(
      `Est. Manual Remediation ($5–$25/page): $${s.estimatedRemediationUsd.low.toLocaleString('en-US')} – $${s.estimatedRemediationUsd.high.toLocaleString('en-US')}`
    );
  }
  lines.push('');

  if (rows.length === 0) {
    lines.push('No PDF files were found.');
  } else {
    for (const [idx, r] of rows.entries()) {
      const sizeStr = formatBytes(r.sizeBytes);
      const pageStr = r.pages !== null ? `${r.pages}p` : 'n/a';
      lines.push(`[${idx + 1}] ${r.status} | ${sizeStr} | ${pageStr} | ${r.source}`);
      if (r.textLayer !== null) {
        lines.push(
          `    Signals: text=${yesNo(r.textLayer)}, tagTree=${yesNo(r.structTree)}, marked=${yesNo(r.marked)}, title=${r.title ? `"${r.title}"` : 'No'}, lang=${r.lang || 'No'}`
        );
      }
      if (r.issues) {
        lines.push(`    Issues:  ${r.issues}`);
      }
    }
  }

  if (report.warnings && report.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    for (const w of report.warnings) {
      lines.push(`  - ${w}`);
    }
  }

  lines.push('');
  lines.push(
    'Disclaimer: Automated structural checks inspect PDF tags/metadata/text layers only and do not guarantee ADA Title II or WCAG 2.1 AA legal compliance.'
  );
  return `${lines.join('\n')}\n`;
}

export function formatReport(report, format = 'summary') {
  const fmt = String(format || 'summary').toLowerCase();
  if (fmt === 'json') return `${JSON.stringify(report, null, 2)}\n`;
  if (fmt === 'md' || fmt === 'markdown') return formatMarkdown(report);
  if (fmt === 'csv') return formatCsv(report);
  if (fmt === 'summary') return formatSummary(report);
  throw new Error(`Unsupported --format "${format}". Expected one of: summary, md, csv, json.`);
}
