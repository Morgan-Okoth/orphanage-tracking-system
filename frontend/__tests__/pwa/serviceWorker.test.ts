import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

/**
 * Loads public/sw.js into a fake service-worker scope and checks what it caches.
 * Rule: only an allowlist of static files is cached. Pages, Next.js data, API
 * calls and anything else go to the network; there is no background sync.
 */

const SW_SOURCE = fs.readFileSync(path.resolve(__dirname, '../../public/sw.js'), 'utf8');
const ORIGIN = 'https://app.example.org';

type Handler = (event: any) => void;

function loadServiceWorker(existingCacheNames: string[] = []) {
  const handlers: Record<string, Handler> = {};
  const addedUrls: string[] = [];
  const openedCaches: string[] = [];
  const deletedCaches: string[] = [];
  const putUrls: string[] = [];

  const cacheStore = {
    addAll: vi.fn(async (urls: string[]) => {
      addedUrls.push(...urls);
    }),
    put: vi.fn(async (req: any) => {
      putUrls.push(typeof req === 'string' ? req : req.url);
    }),
  };

  const cachesMock = {
    open: vi.fn(async (name: string) => {
      openedCaches.push(name);
      return cacheStore;
    }),
    keys: vi.fn(async () => existingCacheNames),
    delete: vi.fn(async (name: string) => {
      deletedCaches.push(name);
      return true;
    }),
    match: vi.fn(async () => undefined),
  };

  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, handler: Handler) => {
      handlers[type] = handler;
    },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(), matchAll: vi.fn(async () => []) },
  };

  const fetchMock = vi.fn(async () => ({ status: 200, clone: () => ({}) }));

  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function('self', 'caches', 'fetch', 'URL', SW_SOURCE)(self, cachesMock, fetchMock, URL);

  return { handlers, addedUrls, openedCaches, deletedCaches, putUrls, cachesMock, cacheStore, fetchMock, self };
}

function fetchEvent(url: string, method = 'GET') {
  const respondWith = vi.fn();
  return { event: { request: { url, method }, respondWith }, respondWith };
}

async function runLifecycle(handler: Handler) {
  let pending: Promise<unknown> = Promise.resolve();
  handler({ waitUntil: (p: Promise<unknown>) => (pending = p) });
  await pending;
}

describe('service worker (public/sw.js)', () => {
  let sw: ReturnType<typeof loadServiceWorker>;

  beforeEach(() => {
    sw = loadServiceWorker(['fts-v2', 'fts-static-v3']);
  });

  it('uses a new cache name, not the old fts-v2', () => {
    expect(SW_SOURCE).toContain("const CACHE_NAME = 'fts-static-v3'");
    expect(SW_SOURCE).not.toMatch(/CACHE_NAME = 'fts-v2'/);
  });

  it('precaches only static files, never pages', async () => {
    await runLifecycle(sw.handlers.install);

    expect(sw.addedUrls.length).toBeGreaterThan(0);
    for (const url of sw.addedUrls) {
      expect(url).toMatch(/\.(png|json|ico|svg|webp)$/);
    }
    for (const page of ['/', '/login', '/public-transparency', '/student', '/admin', '/donate']) {
      expect(sw.addedUrls).not.toContain(page);
    }
  });

  it('deletes every cache except the current one on activate (removes old cached pages)', async () => {
    await runLifecycle(sw.handlers.activate);

    expect(sw.deletedCaches).toEqual(['fts-v2']);
  });

  it('has no background sync handler', () => {
    expect(sw.handlers.sync).toBeUndefined();
    expect(SW_SOURCE).not.toMatch(/addEventListener\(\s*['"]sync['"]/);
    expect(SW_SOURCE).not.toContain('SYNC_REQUESTS');
  });

  it('has no push or message handler that could queue or replay requests', () => {
    expect(sw.handlers.push).toBeUndefined();
    expect(sw.handlers.message).toBeUndefined();
  });

  describe('fetch', () => {
    const neverHandled = [
      '/',
      '/login',
      '/public-transparency',
      '/donate',
      '/student',
      '/student/requests/new',
      '/admin/requests/abc',
      '/auditor/verify/abc',
      '/superadmin',
      '/_next/static/chunks/main.js',
      '/_next/data/build/student.json',
      '/api/anything',
      '/api/v1/payments/txn-1',
      '/student?_rsc=abc',
    ];

    for (const p of neverHandled) {
      it(`leaves ${p} to the network (no respondWith, nothing cached)`, () => {
        const { event, respondWith } = fetchEvent(`${ORIGIN}${p}`);
        sw.handlers.fetch(event);

        expect(respondWith).not.toHaveBeenCalled();
        expect(sw.cacheStore.put).not.toHaveBeenCalled();
      });
    }

    it('ignores cross-origin requests such as the API on another host', () => {
      const { event, respondWith } = fetchEvent(
        'https://financial-transparency-api.morgan-ent.workers.dev/api/v1/payments/txn-1',
      );
      sw.handlers.fetch(event);
      expect(respondWith).not.toHaveBeenCalled();
    });

    it('ignores non-GET requests, even for allowlisted paths', () => {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const { event, respondWith } = fetchEvent(`${ORIGIN}/logo.png`, method);
        sw.handlers.fetch(event);
        expect(respondWith).not.toHaveBeenCalled();
      }
    });

    it('serves allowlisted static files (cache first, network fallback)', async () => {
      const { event, respondWith } = fetchEvent(`${ORIGIN}/logo.png`);
      sw.handlers.fetch(event);

      expect(respondWith).toHaveBeenCalledTimes(1);
      await respondWith.mock.calls[0][0];
      expect(sw.fetchMock).toHaveBeenCalledTimes(1); // cache miss -> network
    });

    it('never writes anything to the cache while handling fetches', async () => {
      for (const p of ['/logo.png', '/manifest.json', '/student', '/']) {
        const { event, respondWith } = fetchEvent(`${ORIGIN}${p}`);
        sw.handlers.fetch(event);
        if (respondWith.mock.calls[0]) await respondWith.mock.calls[0][0];
      }
      expect(sw.cacheStore.put).not.toHaveBeenCalled();
    });
  });
});
