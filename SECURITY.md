# Security Policy

## Scope & Local-Only Guarantee

`ada-title-ii-pdf-audit-cli` runs 100% locally on Node.js 20+ with zero runtime dependencies and sends no telemetry or file uploads to any third-party service.

### Built-in Safety Controls

- **SSRF Protection**: Remote `scan` requests resolve DNS before connecting and reject loopback, private RFC 1918, link-local, CGNAT, and IPv6 ULA/link-local addresses by default (including across HTTP redirects). Private-network targets require the explicit `--allow-private-network` flag.
- **Resource Caps**: PDF reads and downloads enforce strict byte limits (`--max-pdf-bytes`, default 25 MB), request timeouts (`--timeout`, default 15s), redirect hop limits (max 5), and `/FlateDecode` decompression caps (16 MB total per document) to mitigate zip-bomb payloads.
- **CSV Formula Injection Neutralization**: CSV exports prefix cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` with a single quote (`'`) so spreadsheets cannot execute formulas from untrusted PDF titles or URLs.

## Reporting a Vulnerability

Please open a private security advisory on GitHub or email `support@crisplo.com` with reproduction steps.
