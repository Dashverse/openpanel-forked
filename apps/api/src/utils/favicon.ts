// The favicon endpoint never connects to what the caller sends. It reduces the
// input to a hostname and asks two public icon services for that host's icon,
// so a caller can neither reach an internal address nor choose the bytes the
// API serves. The bytes are passed through unchanged (never decoded here) and
// served only if they really are a raster image.

const MAX_HOSTNAME_LENGTH = 253;
const HOSTNAME_LABEL = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const HOSTNAME_PATTERN = new RegExp(
  `^${HOSTNAME_LABEL}(?:\\.${HOSTNAME_LABEL})+$`,
);
const NUMERIC_LAST_LABEL = /\.\d+$/;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/** The lower-cased DNS name in a URL or bare host, or `null`. IP addresses
 * and single-label names such as `localhost` have no public favicon. */
export function hostnameFromInput(raw: string | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(HAS_SCHEME.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const hostname = url.hostname.toLowerCase();
  const isDnsName =
    hostname.length <= MAX_HOSTNAME_LENGTH &&
    HOSTNAME_PATTERN.test(hostname) &&
    !NUMERIC_LAST_LABEL.test(hostname);
  return isDnsName ? hostname : null;
}

// The content type comes from the bytes, never from the upstream header: an
// HTML error page or an SVG must never go out from the API origin as an image.
const SIGNATURES: readonly [string, Buffer, number][] = [
  [
    'image/png',
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    0,
  ],
  ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff]), 0],
  ['image/gif', Buffer.from('GIF8', 'ascii'), 0],
  ['image/x-icon', Buffer.from([0x00, 0x00, 0x01, 0x00]), 0],
];

function startsWith(buffer: Buffer, signature: Buffer, offset: number) {
  return (
    buffer.length >= offset + signature.length &&
    buffer.subarray(offset, offset + signature.length).equals(signature)
  );
}

/** The raster image type the bytes really are, or `null` for anything else. */
export function detectImageContentType(buffer: Buffer): string | null {
  for (const [contentType, signature, offset] of SIGNATURES) {
    if (startsWith(buffer, signature, offset)) return contentType;
  }
  if (
    startsWith(buffer, Buffer.from('RIFF', 'ascii'), 0) &&
    startsWith(buffer, Buffer.from('WEBP', 'ascii'), 8)
  ) {
    return 'image/webp';
  }
  return null;
}

// Google answers with a redirect to `t{n}.gstatic.com`, so that domain is
// allowed too; a redirect anywhere else is not followed.
const PROVIDER_HOSTS = new Set(['icons.duckduckgo.com', 'www.google.com']);
const PROVIDER_REDIRECT_DOMAIN = '.gstatic.com';
const MAX_PROVIDER_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_ICON_BYTES = 256 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const USER_AGENT = 'OpenPanel-FaviconProxy/1.0 (+https://openpanel.dev)';

export const FAVICON_PROVIDERS: readonly ((hostname: string) => URL)[] = [
  (hostname) => new URL(`https://icons.duckduckgo.com/ip3/${hostname}.ico`),
  (hostname) =>
    new URL(`https://www.google.com/s2/favicons?domain=${hostname}&sz=64`),
];

export function isAllowedProviderUrl(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    (PROVIDER_HOSTS.has(url.hostname) ||
      url.hostname.endsWith(PROVIDER_REDIRECT_DOMAIN))
  );
}

export interface ProviderIcon {
  buffer: Buffer;
  contentType: string;
}

/** One request, redirects not followed, so every hop can be vetted first. */
export type FetchHop = (url: URL) => Promise<Response>;

const fetchHop: FetchHop = (url) =>
  fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { 'user-agent': USER_AGENT, accept: 'image/*' },
  });

// A body that is not used is cancelled so its connection is released.
async function discard(response: Response): Promise<null> {
  await response.body?.cancel().catch(() => undefined);
  return null;
}

/** The body, or `null` once it passes `maxBytes`; stops reading right there. */
async function readCapped(
  response: Response,
  maxBytes: number,
): Promise<Buffer | null> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}

/** The icon a provider answers with, or `null`. */
export async function fetchProviderIcon(
  providerUrl: URL,
  fetchOne: FetchHop = fetchHop,
): Promise<ProviderIcon | null> {
  let url = providerUrl;
  for (let hop = 0; hop <= MAX_PROVIDER_REDIRECTS; hop += 1) {
    if (!isAllowedProviderUrl(url)) return null;
    const response = await fetchOne(url);
    const location = response.headers.get('location');
    if (REDIRECT_STATUSES.has(response.status) && location) {
      await discard(response);
      url = new URL(location, url);
      continue;
    }
    if (response.status !== 200) return discard(response);
    if (Number(response.headers.get('content-length') ?? 0) > MAX_ICON_BYTES) {
      return discard(response);
    }
    const buffer = await readCapped(response, MAX_ICON_BYTES);
    if (!buffer) return null;
    const contentType = detectImageContentType(buffer);
    return contentType ? { buffer, contentType } : null;
  }
  return null;
}
