import { describe, expect, it, vi } from 'vitest';
import {
  FAVICON_PROVIDERS,
  detectImageContentType,
  fetchProviderIcon,
  hostnameFromInput,
  isAllowedProviderUrl,
} from './favicon';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
const ICO = Buffer.from([0x00, 0x00, 0x01, 0x00, 1, 2]);

describe('hostnameFromInput', () => {
  it.each([
    ['https://www.google.com/search?q=x', 'www.google.com'],
    ['google.com', 'google.com'],
    ['HTTPS://Frameo.AI/create', 'frameo.ai'],
    ['https://user:pw@example.com:8443/a.svg', 'example.com'],
    ['https://example.com/?x=googleusercontent.com', 'example.com'],
  ])('reduces %j to %j', (input, hostname) => {
    expect(hostnameFromInput(input)).toBe(hostname);
  });

  it.each([
    undefined,
    '',
    'http://localhost:5173',
    'http://127.0.0.1/',
    'http://2130706433/probe.png',
    'http://10.255.255.1/probe.png',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/',
    'file:///etc/passwd',
    'ftp://example.com/x',
    'https://htttps://frameo.ai',
  ])('refuses %j', (input) => {
    expect(hostnameFromInput(input)).toBeNull();
  });
});

describe('detectImageContentType', () => {
  it('names raster images by their bytes', () => {
    expect(detectImageContentType(PNG)).toBe('image/png');
    expect(detectImageContentType(ICO)).toBe('image/x-icon');
    expect(detectImageContentType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(
      'image/jpeg',
    );
    expect(detectImageContentType(Buffer.from('GIF89a'))).toBe('image/gif');
    expect(detectImageContentType(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe(
      'image/webp',
    );
  });

  it('refuses SVG, HTML and anything else', () => {
    expect(
      detectImageContentType(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      ),
    ).toBeNull();
    expect(detectImageContentType(Buffer.from('<html></html>'))).toBeNull();
    expect(detectImageContentType(Buffer.alloc(0))).toBeNull();
  });
});

function response(
  status: number,
  body: Buffer = Buffer.alloc(0),
  headers = {},
) {
  return new Response(
    status === 302 || status === 301 ? null : new Uint8Array(body),
    {
      status,
      headers,
    },
  );
}

describe('fetchProviderIcon', () => {
  const ddg = FAVICON_PROVIDERS[0]!('example.com');
  const google = FAVICON_PROVIDERS[1]!('example.com');

  it('asks only the icon services', () => {
    expect(ddg.toString()).toBe(
      'https://icons.duckduckgo.com/ip3/example.com.ico',
    );
    expect(isAllowedProviderUrl(ddg)).toBe(true);
    expect(isAllowedProviderUrl(google)).toBe(true);
    expect(isAllowedProviderUrl(new URL('https://example.com/x.png'))).toBe(
      false,
    );
    expect(isAllowedProviderUrl(new URL('http://t1.gstatic.com/x'))).toBe(
      false,
    );
  });

  it('returns the icon with the type its bytes have', async () => {
    const fetchOne = vi.fn(async () =>
      response(200, PNG, { 'content-type': 'image/svg+xml' }),
    );
    expect(await fetchProviderIcon(ddg, fetchOne)).toEqual({
      buffer: PNG,
      contentType: 'image/png',
    });
  });

  it('refuses an answer that is not a raster image', async () => {
    const fetchOne = vi.fn(async () =>
      response(200, Buffer.from('<svg><script>alert(1)</script></svg>')),
    );
    expect(await fetchProviderIcon(ddg, fetchOne)).toBeNull();
  });

  it('follows Google to gstatic', async () => {
    const fetchOne = vi
      .fn()
      .mockResolvedValueOnce(
        response(302, undefined, {
          location: 'https://t1.gstatic.com/faviconV2?x',
        }),
      )
      .mockResolvedValueOnce(response(200, ICO));
    expect(await fetchProviderIcon(google, fetchOne)).toEqual({
      buffer: ICO,
      contentType: 'image/x-icon',
    });
    expect(fetchOne).toHaveBeenCalledTimes(2);
  });

  it('does not follow a redirect to any other host', async () => {
    const fetchOne = vi
      .fn()
      .mockResolvedValue(
        response(302, undefined, { location: 'http://169.254.169.254/latest' }),
      );
    expect(await fetchProviderIcon(google, fetchOne)).toBeNull();
    expect(fetchOne).toHaveBeenCalledTimes(1);
  });

  it('never connects to a URL outside the icon services', async () => {
    const fetchOne = vi.fn();
    expect(
      await fetchProviderIcon(new URL('https://example.com/a.png'), fetchOne),
    ).toBeNull();
    expect(fetchOne).not.toHaveBeenCalled();
  });

  it('gives up after a few redirects', async () => {
    const fetchOne = vi
      .fn()
      .mockResolvedValue(
        response(302, undefined, { location: 'https://t1.gstatic.com/loop' }),
      );
    expect(await fetchProviderIcon(google, fetchOne)).toBeNull();
    expect(fetchOne).toHaveBeenCalledTimes(4);
  });

  it('stops reading a body without a length once it passes the cap', async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    const result = await fetchProviderIcon(
      ddg,
      async () => new Response(body, { status: 200 }),
    );
    expect(result).toBeNull();
    expect(pulled).toBeLessThan(10);
  });

  it('cancels the body of a redirect it follows', async () => {
    const cancel = vi.fn();
    const redirect = new Response(new ReadableStream({ cancel }), {
      status: 302,
      headers: { location: 'https://t1.gstatic.com/x' },
    });
    const fetchOne = vi
      .fn()
      .mockResolvedValueOnce(redirect)
      .mockResolvedValueOnce(response(200, PNG));
    expect(await fetchProviderIcon(google, fetchOne)).not.toBeNull();
    expect(cancel).toHaveBeenCalled();
  });

  it('refuses an icon over the size cap', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(300 * 1024)]);
    expect(
      await fetchProviderIcon(ddg, async () => response(200, big)),
    ).toBeNull();
  });
});
