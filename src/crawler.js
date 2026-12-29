import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { DEFAULT_MAX_PDF_BYTES, inspectPdfBuffer } from './pdf-inspector.js';

const USER_AGENT = 'ada-title-ii-pdf-audit-cli/1.0.0 (+https://github.com/ww1049282751/ada-title-ii-pdf-audit-cli)';
const MAX_REDIRECTS = 5;
const MAX_TEXT_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MB for sitemap XML / HTML
const MAX_SITEMAP_DEPTH = 3;
const MAX_CHILD_SITEMAPS = 50;

export function isPrivateIp(ip) {
  if (!ip) return true;
  // Strip IPv6 zone index if present
  const clean = ip.replace(/%.+$/, '').toLowerCase();
  if (clean.startsWith('::ffff:')) {
    return isPrivateIp(clean.slice(7));
  }
  const version = net.isIP(clean);
  if (version === 4) {
    const parts = clean.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }
  if (version === 6) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true; // ULA fc00::/7
    if (/^fe[89ab]/.test(clean)) return true; // Link-local fe80::/10
    if (clean.startsWith('ff')) return true; // Multicast
    return false;
  }
  return true;
}

export async function assertSafeUrl(rawUrl, options = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}" (only http/https allowed).`);
  }
  if (options.allowPrivateNetwork) {
    return parsed;
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error(`Blocked local/private hostname "${host}" (pass --allow-private-network to override).`);
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error(`Blocked private/loopback IP "${host}" (pass --allow-private-network to override).`);
    }
    return parsed;
  }

  let records;
  try {
    records = await lookup(host, { all: true });
  } catch (err) {
    throw new Error(`DNS lookup failed for "${host}": ${err.message}`);
  }
  if (!records || records.length === 0) {
    throw new Error(`DNS returned no addresses for "${host}".`);
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw new Error(
        `Blocked "${host}" because it resolved to private/loopback IP ${rec.address} (pass --allow-private-network to override).`
      );
    }
  }
  return parsed;
}

async function readBoundedBuffer(response, maxBytes) {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    await response.body?.cancel?.();
    throw new Error(`Response size (${declared} bytes) exceeds limit (${maxBytes} bytes).`);
  }
  if (!response.body) return Buffer.alloc(0);

  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      await response.body?.cancel?.();
      throw new Error(`Response exceeded maximum allowed size (${maxBytes} bytes).`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

export async function safeFetch(rawUrl, options = {}) {
  const {
    method = 'GET',
    headers = {},
    timeoutMs = 15000,
    allowPrivateNetwork = false
  } = options;

  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await assertSafeUrl(currentUrl, { allowPrivateNetwork });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(currentUrl, {
        method,
        headers: { 'User-Agent': USER_AGENT, ...headers },
        redirect: 'manual',
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel?.();
      if (!location) return { response: res, finalUrl: currentUrl };
      if (hop === MAX_REDIRECTS) {
        throw new Error(`Too many redirects (>${MAX_REDIRECTS}) while fetching ${rawUrl}`);
      }
      currentUrl = new URL(location, currentUrl).href;
      continue;
    }

    return { response: res, finalUrl: currentUrl };
  }
  throw new Error(`Failed to fetch ${rawUrl}`);
}

export function isPdfUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return /\.pdf$/i.test(decodeURIComponent(parsed.pathname));
  } catch {
    return /\.pdf(?:$|\?|#)/i.test(String(rawUrl));
  }
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

export function parseSitemapXml(xmlText) {
  const isIndex = /<\s*(?:[a-z0-9_-]+:)?sitemapindex\b/i.test(xmlText);
  const locs = [];
  const locRe = /<\s*(?:[a-z0-9_-]+:)?loc\b[^>]*>([\s\S]*?)<\s*\/\s*(?:[a-z0-9_-]+:)?loc\s*>/gi;
  let m;
  while ((m = locRe.exec(xmlText)) !== null) {
    const cleaned = decodeXmlEntities(m[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1'));
    if (cleaned) locs.push(cleaned);
  }
  return { isIndex, locs };
}

export function extractLinksFromHtml(html, baseUrl) {
  const pdfUrls = new Set();
  const pageUrls = new Set();
  const base = new URL(baseUrl);

  const attrRe = /(?:href|src|data)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
  let m;
  while ((m = attrRe.exec(html)) !== null) {
    const raw = decodeXmlEntities(m[1] || m[2] || m[3] || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!raw || raw.startsWith('#') || /^(?:mailto|tel|javascript|data):/i.test(raw)) continue;
    let resolved;
    try {
      resolved = new URL(raw, base);
    } catch {
      continue;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
    resolved.hash = '';
    const href = resolved.href;
    if (isPdfUrl(href)) {
      pdfUrls.add(href);
    } else if (
      resolved.origin === base.origin &&
      !/\.(?:png|jpe?g|gif|webp|svg|ico|css|js|mjs|woff2?|ttf|eot|zip|gz|tar|mp4|mp3|wav|avi|mov|xml|json)$/i.test(
        resolved.pathname
      )
    ) {
      pageUrls.add(href);
    }
  }
  return { pdfUrls: [...pdfUrls], pageUrls: [...pageUrls] };
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

async function probePdfMetadata(url, options) {
  const { timeoutMs, allowPrivateNetwork } = options;
  try {
    let { response, finalUrl } = await safeFetch(url, {
      method: 'HEAD',
      timeoutMs,
      allowPrivateNetwork
    });
    await response.body?.cancel?.();

    if (response.status === 405 || response.status === 501) {
      const rangeRes = await safeFetch(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        timeoutMs,
        allowPrivateNetwork
      });
      response = rangeRes.response;
      finalUrl = rangeRes.finalUrl;
      await response.body?.cancel?.();
    }

    let contentLength = Number(response.headers.get('content-length') || 0) || null;
    const contentRange = response.headers.get('content-range');
    if (contentRange) {
      const totalMatch = /\/(\d+)$/.exec(contentRange);
      if (totalMatch) contentLength = Number(totalMatch[1]);
    }

    return {
      url,
      finalUrl,
      httpStatus: response.status,
      contentLength,
      contentType: response.headers.get('content-type') || null,
      lastModified: response.headers.get('last-modified') || null,
      probeError: null
    };
  } catch (err) {
    return {
      url,
      finalUrl: url,
      httpStatus: null,
      contentLength: null,
      contentType: null,
      lastModified: null,
      probeError: err.message
    };
  }
}

/**
 * Discover PDF links from a public URL, sitemap.xml URL, or pre-loaded sitemap XML,
 * probe file sizes via HEAD, and optionally inspect up to `inspectLimit` PDFs locally.
 */
export async function scanTarget(target, options = {}) {
  const {
    sitemapXmlText = null,
    maxPages = 25,
    maxPdfs = 500,
    inspectLimit = 5,
    maxPdfBytes = DEFAULT_MAX_PDF_BYTES,
    concurrency = 4,
    timeoutMs = 15000,
    allowPrivateNetwork = false
  } = options;

  const discoveredPdfs = new Map(); // url -> { source }
  const candidatePages = [];
  const seenPages = new Set();
  const seenSitemaps = new Set();
  const warnings = [];

  const recordPdf = (url, source) => {
    if (discoveredPdfs.size >= maxPdfs) return;
    if (!discoveredPdfs.has(url)) {
      discoveredPdfs.set(url, { url, foundOn: source });
    }
  };

  const queuePage = (url) => {
    if (seenPages.has(url) || candidatePages.length >= maxPages * 4) return;
    seenPages.add(url);
    candidatePages.push(url);
  };

  const processSitemapText = async (xmlText, sourceLabel, depth = 0) => {
    const { isIndex, locs } = parseSitemapXml(xmlText);
    if (isIndex) {
      if (depth >= MAX_SITEMAP_DEPTH) {
        warnings.push(`Skipped nested sitemap beyond depth ${MAX_SITEMAP_DEPTH}: ${sourceLabel}`);
        return;
      }
      for (const childUrl of locs.slice(0, MAX_CHILD_SITEMAPS)) {
        await fetchAndProcessSitemap(childUrl, depth + 1);
      }
      return;
    }
    for (const loc of locs) {
      if (isPdfUrl(loc)) {
        recordPdf(loc, sourceLabel);
      } else {
        queuePage(loc);
      }
    }
  };

  const fetchAndProcessSitemap = async (sitemapUrl, depth = 0) => {
    if (seenSitemaps.has(sitemapUrl) || seenSitemaps.size >= MAX_CHILD_SITEMAPS) return;
    seenSitemaps.add(sitemapUrl);
    try {
      const { response, finalUrl } = await safeFetch(sitemapUrl, {
        method: 'GET',
        timeoutMs,
        allowPrivateNetwork
      });
      if (!response.ok) {
        await response.body?.cancel?.();
        warnings.push(`Sitemap returned HTTP ${response.status}: ${sitemapUrl}`);
        return;
      }
      const buf = await readBoundedBuffer(response, MAX_TEXT_RESPONSE_BYTES);
      await processSitemapText(buf.toString('utf8'), finalUrl, depth);
    } catch (err) {
      warnings.push(`Could not read sitemap ${sitemapUrl}: ${err.message}`);
    }
  };

  if (sitemapXmlText !== null) {
    await processSitemapText(sitemapXmlText, target, 0);
  } else {
    const parsedTarget = await assertSafeUrl(target, { allowPrivateNetwork });
    if (isPdfUrl(parsedTarget.href)) {
      recordPdf(parsedTarget.href, 'direct');
    } else if (/\.xml(?:$|\?)/i.test(parsedTarget.pathname)) {
      await fetchAndProcessSitemap(parsedTarget.href, 0);
    } else {
      // Discover sitemaps via robots.txt and fallback /sitemap.xml
      const origin = parsedTarget.origin;
      const sitemapSeeds = new Set();
      try {
        const { response } = await safeFetch(`${origin}/robots.txt`, {
          method: 'GET',
          timeoutMs,
          allowPrivateNetwork
        });
        if (response.ok) {
          const robotsBuf = await readBoundedBuffer(response, 512 * 1024);
          const robotsText = robotsBuf.toString('utf8');
          for (const line of robotsText.split(/\r?\n/)) {
            const m = /^\s*Sitemap:\s*(\S+)/i.exec(line);
            if (m) sitemapSeeds.add(m[1].trim());
          }
        } else {
          await response.body?.cancel?.();
        }
      } catch {
        // robots.txt optional
      }
      sitemapSeeds.add(`${origin}/sitemap.xml`);
      for (const sm of sitemapSeeds) {
        await fetchAndProcessSitemap(sm, 0);
      }
      queuePage(parsedTarget.href);
    }
  }

  // Crawl discovered HTML pages (bounded by maxPages) to find embedded PDF links
  const pagesToCrawl = candidatePages.slice(0, maxPages);
  let pagesCrawled = 0;
  if (pagesToCrawl.length > 0 && discoveredPdfs.size < maxPdfs) {
    await runPool(pagesToCrawl, concurrency, async (pageUrl) => {
      if (discoveredPdfs.size >= maxPdfs) return;
      try {
        const { response, finalUrl } = await safeFetch(pageUrl, {
          method: 'GET',
          headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1' },
          timeoutMs,
          allowPrivateNetwork
        });
        if (!response.ok) {
          await response.body?.cancel?.();
          return;
        }
        const ct = (response.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('application/pdf')) {
          await response.body?.cancel?.();
          recordPdf(finalUrl, pageUrl);
          return;
        }
        if (!ct.includes('text/html') && !ct.includes('application/xhtml')) {
          await response.body?.cancel?.();
          return;
        }
        const htmlBuf = await readBoundedBuffer(response, MAX_TEXT_RESPONSE_BYTES);
        pagesCrawled += 1;
        const { pdfUrls } = extractLinksFromHtml(htmlBuf.toString('utf8'), finalUrl);
        for (const pdf of pdfUrls) {
          recordPdf(pdf, finalUrl);
        }
      } catch (err) {
        warnings.push(`Skipped page ${pageUrl}: ${err.message}`);
      }
    });
  }

  // Probe all discovered PDFs for HTTP status and byte size
  const pdfList = [...discoveredPdfs.values()];
  const probed = await runPool(pdfList, concurrency, async (entry) => {
    const meta = await probePdfMetadata(entry.url, { timeoutMs, allowPrivateNetwork });
    return { ...entry, ...meta, inspection: null };
  });

  // Optionally download & run deterministic structural accessibility pre-checks
  const maxToInspect = inspectLimit === Infinity ? probed.length : Math.max(0, inspectLimit);
  const toInspect = probed.filter((item) => item.httpStatus && item.httpStatus < 400).slice(0, maxToInspect);

  if (toInspect.length > 0) {
    await runPool(toInspect, Math.min(concurrency, 3), async (item) => {
      if (item.contentLength && item.contentLength > maxPdfBytes) {
        item.inspection = {
          name: item.url,
          ok: false,
          status: 'ERROR',
          pdfVersion: null,
          fileSizeBytes: item.contentLength,
          pageCount: 0,
          signals: null,
          issues: [`Skipped download: file size (${item.contentLength} bytes) exceeds --max-pdf-bytes (${maxPdfBytes})`],
          estimatedRemediationUsd: { low: 0, high: 0 }
        };
        return;
      }
      try {
        const { response } = await safeFetch(item.url, {
          method: 'GET',
          timeoutMs,
          allowPrivateNetwork
        });
        if (!response.ok) {
          await response.body?.cancel?.();
          item.inspection = {
            name: item.url,
            ok: false,
            status: 'ERROR',
            pdfVersion: null,
            fileSizeBytes: item.contentLength || 0,
            pageCount: 0,
            signals: null,
            issues: [`Download failed with HTTP ${response.status}`],
            estimatedRemediationUsd: { low: 0, high: 0 }
          };
          return;
        }
        const buf = await readBoundedBuffer(response, maxPdfBytes);
        if (!item.contentLength) item.contentLength = buf.length;
        item.inspection = inspectPdfBuffer(buf, { name: item.url, maxBytes: maxPdfBytes });
      } catch (err) {
        item.inspection = {
          name: item.url,
          ok: false,
          status: 'ERROR',
          pdfVersion: null,
          fileSizeBytes: item.contentLength || 0,
          pageCount: 0,
          signals: null,
          issues: [`Download error: ${err.message}`],
          estimatedRemediationUsd: { low: 0, high: 0 }
        };
      }
    });
  }

  return {
    mode: 'scan',
    target,
    generatedAt: new Date().toISOString(),
    stats: summarizeScanResults(probed, pagesCrawled, seenSitemaps.size),
    warnings,
    items: probed
  };
}

function summarizeScanResults(items, pagesCrawled, sitemapsRead) {
  let totalBytes = 0;
  let inspectedCount = 0;
  let totalInspectedPages = 0;
  let scannedOrLocked = 0;
  let unstructuredDigital = 0;
  let passBasicSignals = 0;
  let errors = 0;
  let estLowUsd = 0;
  let estHighUsd = 0;

  for (const item of items) {
    if (typeof item.contentLength === 'number' && item.contentLength > 0) {
      totalBytes += item.contentLength;
    }
    const ins = item.inspection;
    if (!ins) continue;
    inspectedCount += 1;
    totalInspectedPages += ins.pageCount || 0;
    estLowUsd += ins.estimatedRemediationUsd?.low || 0;
    estHighUsd += ins.estimatedRemediationUsd?.high || 0;
    if (ins.status === 'SCANNED_OR_LOCKED') scannedOrLocked += 1;
    else if (ins.status === 'UNSTRUCTURED_DIGITAL') unstructuredDigital += 1;
    else if (ins.status === 'PASS_BASIC_SIGNALS') passBasicSignals += 1;
    else errors += 1;
  }

  return {
    sitemapsRead,
    pagesCrawled,
    totalPdfsFound: items.length,
    totalKnownBytes: totalBytes,
    inspectedCount,
    totalInspectedPages,
    scannedOrLocked,
    unstructuredDigital,
    passBasicSignals,
    errors,
    estimatedRemediationUsd: { low: estLowUsd, high: estHighUsd }
  };
}
