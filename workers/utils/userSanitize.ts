/**
 * Remove credential fields from a user row before it leaves the API.
 * Adds `hasPin` so clients can tell whether a PIN is set without seeing the hash.
 */
export function toPublicUser<T extends { passwordHash?: unknown; pinHash?: string | null }>(
  user: T
): Omit<T, 'passwordHash' | 'pinHash'> & { hasPin: boolean } {
  const { passwordHash: _passwordHash, pinHash, ...rest } = user as T & {
    passwordHash?: unknown;
    pinHash?: string | null;
  };
  return { ...(rest as Omit<T, 'passwordHash' | 'pinHash'>), hasPin: !!pinHash };
}
