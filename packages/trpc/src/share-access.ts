import { createHmac, timingSafeEqual } from 'node:crypto';

// Sign-in for a password-protected share: after the password is checked the
// server sets this cookie to a value only it can produce (an HMAC over the
// share id, its password hash and an expiry, keyed with COOKIE_SECRET).
// Changing the password invalidates every issued cookie.

type Share = { id: string; public: boolean; password: string | null };

export const SHARE_ACCESS_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

export function shareAccessCookieName(shareId: string) {
  return `shared-overview-${shareId}`;
}

function sign(share: { id: string; password: string }, expiresAt: number) {
  const secret = process.env.COOKIE_SECRET;
  if (!secret) {
    throw new Error('COOKIE_SECRET is not set');
  }
  return createHmac('sha256', secret)
    .update(`share-overview:${share.id}:${share.password}:${expiresAt}`)
    .digest('base64url');
}

export function createShareAccessToken(
  share: { id: string; password: string },
  now = Date.now(),
) {
  const expiresAt = Math.floor(now / 1000) + SHARE_ACCESS_MAX_AGE_SECONDS;
  return `${expiresAt}.${sign(share, expiresAt)}`;
}

/** Whether a signed-out caller may view this share. */
export function canViewShare(
  share: Share | null | undefined,
  cookies: Record<string, string | undefined> | undefined,
  now = Date.now(),
): boolean {
  if (!share?.public) {
    return false;
  }
  if (!share.password) {
    return true;
  }

  const [expiresAt, signature] =
    cookies?.[shareAccessCookieName(share.id)]?.split('.') ?? [];
  const expiresAtSeconds = Number(expiresAt);
  if (
    !signature ||
    !Number.isInteger(expiresAtSeconds) ||
    expiresAtSeconds * 1000 < now
  ) {
    return false;
  }

  try {
    const expected = Buffer.from(
      sign({ id: share.id, password: share.password }, expiresAtSeconds),
    );
    const actual = Buffer.from(signature);
    return (
      actual.length === expected.length && timingSafeEqual(actual, expected)
    );
  } catch {
    return false;
  }
}
