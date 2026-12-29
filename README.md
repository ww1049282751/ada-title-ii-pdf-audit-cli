# ada-title-ii-pdf-audit-cli

[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0%20Runtime-059669)](#security--privacy)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Zero-dependency Node.js CLI to **discover every `.pdf` across a municipal, county, K-12 school district, or public university website** (`sitemap.xml` / `robots.txt` / HTML pages) and run **100% local ADA Title II / ISO 14289-1 (PDF/UA) structural accessibility pre-checks**.

Built for public-sector webmasters, civic tech teams, and accessibility engineers who need an honest 60-second inventory of their PDF backlog before the **U.S. DOJ ADA Title II (28 CFR Part 35)** compliance deadlines—without uploading sensitive documents to a cloud API.

---

## 10-Second Quick Start

Run directly with `npx` (zero global install, zero API key, zero uploads):

```bash
# 1. Discover & pre-check PDFs from any public website or sitemap.xml
npx -y github:ww1049282751/ada-title-ii-pdf-audit-cli https://example.gov/sitemap.xml --format md

# 2. Audit a local folder of PDFs 100% offline and export a spreadsheet-safe CSV
npx -y github:ww1049282751/ada-title-ii-pdf-audit-cli audit ./public-pdfs --format csv --out pdf-inventory.csv

# 3. Inventory-only scan (discover all PDFs + file sizes via HEAD without downloading PDFs)
npx -y github:ww1049282751/ada-title-ii-pdf-audit-cli scan https://example.gov --inspect 0 --format md
```

---

## What It Checks

For each discovered or local PDF, the CLI runs a deterministic binary parser (native `node:zlib` `/FlateDecode` + PDF 1.5+ `/ObjStm` support) and reports:

| Signal | Why It Matters (WCAG 2.1 AA / PDF/UA) |
| :--- | :--- |
| **Extractable Text Layer** | Separates searchable digital PDFs from image-only scans that are completely silent to screen readers. |
| **Tag Tree (`/StructTreeRoot`)** | Verifies whether a structural tag tree exists for headings, lists, and reading order. |
| **Marked Flag (`/MarkInfo /Marked true`)** | Required ISO 14289-1 (PDF/UA) declaration that content streams are tagged. |
| **Document Title (`/Title` / XMP `dc:title`)** | Required for WCAG 2.4.2 (Page Titled) and PDF/UA window title identification. |
| **Document Language (`/Lang` / XMP `dc:language`)** | Required for WCAG 3.1.1 (Language of Page) so assistive tech uses the right pronunciation rules. |
| **Encryption (`/Encrypt`)** | Flags locked documents that require decryption or manual remediation. |

Each inspected PDF is placed into an honest, deterministic triage bucket:

- `SCANNED_OR_LOCKED` — Image-only scan (no extractable text), encrypted, or unreadable PDF. Requires OCR or manual remediation.
- `UNSTRUCTURED_DIGITAL` — Has searchable text, but lacks a tag tree (`/StructTreeRoot`), `/Marked true`, `/Title`, or `/Lang`. Strong candidate for converting into accessible HTML5 web pages or structured PDF tagging.
- `PASS_BASIC_SIGNALS` — Core machine-readable structural signals are present (human reading-order, table header, and alt-text verification is still required).

---

## Real Terminal Output Sample

```text
$ npx -y github:ww1049282751/ada-title-ii-pdf-audit-cli audit ./sample-municipal-pdfs

ADA Title II PDF Audit CLI — Structural Pre-Check Summary
=========================================================
Target:       ./sample-municipal-pdfs
PDFs Found:   3 (4.21 KB)
Inspected:    3 PDF(s) (4 pages)
Risk Buckets: 1 SCANNED_OR_LOCKED | 1 UNSTRUCTURED_DIGITAL | 1 PASS_BASIC_SIGNALS | 0 ERROR
Est. Manual Remediation ($5–$25/page): $15 – $75

[1] PASS_BASIC_SIGNALS | 1.38 KB | 1p | accessible-notice.pdf
    Signals: text=Yes, tagTree=Yes, marked=Yes, title="Accessible Public Notice", lang=en-US
[2] UNSTRUCTURED_DIGITAL | 1.62 KB | 2p | zoning-packet.pdf
    Signals: text=Yes, tagTree=No, marked=No, title=No, lang=No
    Issues:  Missing /StructTreeRoot (untagged PDF — screen readers lack heading/reading-order tree); Missing /MarkInfo /Marked true flag; Missing document /Title metadata; Missing document /Lang metadata (WCAG 3.1.1 Language of Page)
[3] SCANNED_OR_LOCKED | 1.21 KB | 1p | scanned-minutes-2019.pdf
    Signals: text=No, tagTree=No, marked=No, title=No, lang=No
    Issues:  No extractable text layer detected (1 image object(s)) — likely scanned image-only PDF; Missing /StructTreeRoot...

Disclaimer: Automated structural checks inspect PDF tags/metadata/text layers only and do not guarantee ADA Title II or WCAG 2.1 AA legal compliance.
```

---

## U.S. DOJ ADA Title II Compliance Timeline (28 CFR Part 35)

The U.S. Department of Justice final rule on Web and Mobile App Accessibility requires state and local government entities to meet **WCAG 2.1 Level AA** on the following statutory schedule:

| Public Entity Tier (`28 CFR § 35.200`) | Compliance Deadline | Typical Examples |
| :--- | :--- | :--- |
| **Population 50,000 or more** (plus state agencies & public universities) | **April 24, 2026** | Cities, counties, large independent school districts, state universities |
| **Population under 50,000** & **Special District Governments** | **April 26, 2027** | Small towns, rural counties, transit/water/library special districts |
| **Archived Web Content Exception** (`28 CFR § 35.201`) | Conditional exemption | Legacy PDFs retained solely for reference/research in a clearly designated archive area and not altered after archiving |

> **Important:** Automated checks cannot guarantee ADA Title II or WCAG 2.1 AA legal compliance, and accessibility overlay widgets do not fix underlying inaccessible PDFs. Use this CLI to scope your backlog honestly before choosing between HTML conversion, archiving, or manual PDF remediation.

---

## CLI Options

```text
Usage:
  ada-pdf-audit scan <url-or-sitemap> [options]
  ada-pdf-audit audit <pdf-file-or-directory> [options]

Options:
  --format <summary|md|csv|json>  Output format (default: summary)
  --out <file>                    Write report to file instead of stdout
  --inspect <N|all>               Remote PDFs to download & inspect during scan (default: 5; 0 = inventory only)
  --sitemap-file <path>           Parse a local sitemap.xml file
  --max-pages <N>                 Max same-origin HTML pages to crawl for PDF links (default: 25)
  --max-pdfs <N>                  Max unique PDF URLs to inventory (default: 500)
  --max-pdf-bytes <bytes>         Max bytes per PDF read/download (default: 26214400 = 25 MB)
  --concurrency <N>               Parallel HTTP requests, 1..10 (default: 4)
  --timeout <ms>                  Per-request HTTP timeout in ms (default: 15000)
  --allow-private-network         Allow localhost/private IPs during scan (blocked by default)
  --fail-on-issues                Exit with code 2 if any audited PDF has structural issues
  -v, --version                   Print version
  -h, --help                      Show help
```

---

## Security & Privacy

- **Zero Runtime Dependencies**: Pure ESM using Node.js 20+ standard library (`node:zlib`, `node:dns`, `node:net`, `fetch`).
- **100% Local Processing**: No customer or student PDFs are ever uploaded to external APIs (FERPA-friendly for K-12 and higher-ed audits).
- **SSRF Defense**: Remote `scan` resolves DNS and blocks loopback, private RFC 1918, link-local, CGNAT, and IPv6 ULA addresses by default—including across redirects.
- **Spreadsheet Safety**: CSV output neutralizes formula-injection prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`).

---

## Next Steps: Remediating Your PDF Backlog

Once this CLI surfaces dozens or hundreds of untagged or scanned PDFs on your public site, the next step is triaging what to archive, what to convert into native accessible web pages, and what needs manual remediation:

- **Convert clean digital PDFs into WCAG 2.1 AA HTML5 / WordPress Gutenberg pages (100% local, zero uploads):** [`CivicReflow`](https://civicreflow.crisplo.com) — browser-local workbench & WordPress plugin built for municipal, K-12, and higher-ed teams.
- **Draft structured Accessibility Conformance Reports (ACR) locally in the browser:** [`ACRDraft`](https://acrdraft.crisplo.com) — zero-upload WCAG 2.1 AA / Section 508 ACR authoring tool.
- **Run ADA Title II PDF audits directly inside Claude Desktop, Cursor, or VS Code:** [`ada-pdf-mcp`](https://github.com/ww1049282751/ada-pdf-mcp) — open-source local `stdio` Model Context Protocol (MCP) server.

---

## Development & Tests

```bash
git clone https://github.com/ww1049282751/ada-title-ii-pdf-audit-cli.git
cd ada-title-ii-pdf-audit-cli
npm test
```

## License

[MIT](LICENSE)
