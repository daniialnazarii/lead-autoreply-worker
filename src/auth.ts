// Secret comparison that doesn't leak the secret through response timing.

async function sha256(s: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
}

/**
 * Constant-time compare (admin key, Telegram webhook secret). Hashing first gives
 * both sides the same length (timingSafeEqual requires that) without revealing
 * the real secret's length. An unset/empty expected secret never matches.
 */
export async function secretEquals(given: string | undefined | null, expected: string | undefined): Promise<boolean> {
  if (!expected || !given) return false;
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}
