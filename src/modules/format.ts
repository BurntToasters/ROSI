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

function startsWithHttpScheme(text: string): boolean {
  const head = text.slice(0, 8).toLowerCase();
  return head.startsWith('https://') || head.startsWith('http://');
}

const URL_TOKEN_WHITESPACE = /\s/;

/**
 * A token ends at whitespace, quotes, or angle brackets. An apostrophe is part
 * of the credential, path, query, or fragment unless it opens the next link.
 */
function urlTokenStopIndex(text: string): number {
  for (let index = 0; index < text.length; index += 1) {
    const character = text.charAt(index);
    const stop =
      URL_TOKEN_WHITESPACE.test(character) ||
      character === '"' ||
      character === '<' ||
      character === '>' ||
      (character === "'" && startsWithHttpScheme(text.slice(index + 1)));
    if (stop) return index;
  }
  return -1;
}

/** End of an http(s) token, including existing redaction markers. */
function urlTokenEnd(tail: string): number {
  const marker = '<redacted>';
  let end = urlTokenStopIndex(tail);
  if (end === -1) end = tail.length;
  for (;;) {
    const rest = tail.slice(end);
    const last = tail.charAt(end - 1);
    if (rest.startsWith(marker) && (last === '?' || last === '#')) {
      end += marker.length;
    } else if (rest.startsWith(`?${marker}`) || rest.startsWith(`#${marker}`)) {
      end += marker.length + 1;
    } else {
      break;
    }
  }
  const next = urlTokenStopIndex(tail.slice(end));
  return next === -1 ? tail.length : end + next;
}

const TRAILING_URL_PUNCTUATION = /[)\]},.;']$/;

/** Applies `redactUrl` to every http(s) link in free text. */
export function redactUrlsInText(text: string): string {
  let out = '';
  let rest = text;
  for (;;) {
    const start = rest.search(/https?:\/\//i);
    if (start === -1) break;
    out += rest.slice(0, start);
    const tail = rest.slice(start);
    let token = tail.slice(0, urlTokenEnd(tail));
    while (TRAILING_URL_PUNCTUATION.test(token)) token = token.slice(0, -1);
    out += redactUrl(token);
    rest = tail.slice(token.length);
  }
  return out + rest;
}
