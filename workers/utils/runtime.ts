/**
 * Local demo guard and clock.
 *
 * Demo features (mock payouts, a movable clock, demo-only endpoints) need ALL of:
 *  - DEMO_MODE === 'local'. Set only in wrangler.demo.toml, which is never deployed
 *    (it also has workers_dev = false, so a deploy would get no public URL);
 *  - no live payment key present (PAYSTACK_SECRET_KEY starting with sk_live_);
 *  - ENVIRONMENT !== 'production';
 *  - for HTTP requests: a localhost / 127.0.0.1 host.
 *
 * ENVIRONMENT alone is not trusted: `wrangler deploy` without --env ships the
 * top-level vars, where ENVIRONMENT is "development".
 */
export interface RuntimeEnv {
  DEMO_MODE?: string;
  ENVIRONMENT?: string;
  PAYSTACK_SECRET_KEY?: string;
  CACHE?: KVNamespace;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isLocalDemo(env: RuntimeEnv | undefined, requestUrl?: string): boolean {
  if (!env || env.DEMO_MODE !== 'local') return false;
  if (env.ENVIRONMENT === 'production') return false;
  if (typeof env.PAYSTACK_SECRET_KEY === 'string' && env.PAYSTACK_SECRET_KEY.startsWith('sk_live_')) return false;
  if (requestUrl !== undefined) {
    try {
      if (!LOCAL_HOSTS.has(new URL(requestUrl).hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export const DEMO_CLOCK_KEY = 'demo:clock_offset_ms';

/** Current time. In the local demo an admin-set offset is applied so the window can be shown on any day. */
export async function currentTime(env: RuntimeEnv | undefined, requestUrl?: string): Promise<Date> {
  if (isLocalDemo(env, requestUrl) && env?.CACHE) {
    const raw = await env.CACHE.get(DEMO_CLOCK_KEY);
    const offset = raw ? Number(raw) : 0;
    if (Number.isFinite(offset) && offset !== 0) return new Date(Date.now() + offset);
  }
  return new Date();
}
