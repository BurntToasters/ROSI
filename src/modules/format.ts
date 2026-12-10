// Shared text helpers for byte sizes and host names.

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/** Byte size as text. Empty for a missing, negative, or non-finite value. */
export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes === 0) return '0 B';
  const k = 1024;
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), SIZE_UNITS.length - 1);
  // Under 1 byte the log is negative, so clamp to the first unit.
  let unit = Math.max(i, 0);
  let value = parseFloat((bytes / Math.pow(k, unit)).toFixed(2));
  // Rounding can reach the next unit (1048575 bytes is 1024.00 KB), so pick the unit after rounding.
  if (value >= k && unit < SIZE_UNITS.length - 1) {
    unit += 1;
    value = parseFloat((bytes / Math.pow(k, unit)).toFixed(2));
  }
  return value + ' ' + SIZE_UNITS[unit];
}

/** Host name of a URL, or an empty string when it is missing or does not parse. */
export function hostFromUrl(url: string | null | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/**
 * Link form for diagnostics. Drops credentials; a query or fragment becomes a
 * marker, since it can carry a signed token. Mirrors `redact_url_for_diagnostics`.
 * A URL the parser rejects is replaced as a whole; partially parsing a broken
 * authority could leak the part that failed.
 */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url.trim());
    const hasQuery = (parsed.href.split('#')[0] ?? '').includes('?');
    const hasFragment = parsed.href.includes('#');
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    let redacted = parsed.href;
    if (hasQuery) redacted += '?<redacted>';
    if (hasFragment) redacted += '#<redacted>';
    return redacted;
  } catch {
    return '<redacted-url>';
  }
}

/** Applies `redactUrl` to every http(s) link in free text. */
export function redactUrlsInText(text: string): string {
  // The marker alternative keeps already-redacted backend lines idempotent.
  return text.replace(
    /https?:\/\/[^\s"'<>]*(?:[?#]<redacted>)+[^\s"'<>]*|https?:\/\/[^\s"'<>]+/gi,
    (token) => {
      const trailing = token.match(/[)\].,;]+$/)?.[0] ?? '';
      const core = trailing ? token.slice(0, -trailing.length) : token;
      return `${redactUrl(core)}${trailing}`;
    }
  );
}
