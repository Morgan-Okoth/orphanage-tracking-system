/**
 * IntaSend webhook authentication.
 *
 * IntaSend includes the challenge string configured in its dashboard in every
 * webhook payload. We fail closed: if no challenge is configured on our side,
 * or the payload's challenge does not match, the webhook is rejected.
 */

/** Constant-time string comparison. */
function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) {
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  }
  return diff === 0;
}

export function isValidIntaSendChallenge(
  provided: unknown,
  expected: string | undefined,
): boolean {
  if (!expected) return false;
  if (typeof provided !== 'string' || provided.length === 0) return false;
  return safeEqual(provided, expected);
}
