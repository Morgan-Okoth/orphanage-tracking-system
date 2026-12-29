/**
 * An expected, rule-based failure with a stable code and HTTP status.
 * Handlers return these to the client as-is; anything else is a 500.
 */
export class DomainError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: 400 | 401 | 403 | 404 | 409 | 423 | 429 = 400,
    message?: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message ?? code);
    this.name = 'DomainError';
  }
}

/** Client IP and user agent, recorded in audit rows. */
export interface RequestMeta {
  ipAddress: string;
  userAgent: string;
}

export const SYSTEM_META: RequestMeta = { ipAddress: 'system', userAgent: 'system' };
