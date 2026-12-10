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

/**
 * Paystack signs the raw request body with HMAC-SHA512 (hex) using the secret key
 * and sends it in the `x-paystack-signature` header.
 */
export async function verifyPaystackSignature(
  rawBody: string,
  signature: string | undefined | null,
  secretKey: string | undefined,
): Promise<boolean> {
  if (!secretKey || !signature) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secretKey),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody));
  const expected = Array.from(new Uint8Array(mac))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return safeEqual(expected, signature.toLowerCase());
}