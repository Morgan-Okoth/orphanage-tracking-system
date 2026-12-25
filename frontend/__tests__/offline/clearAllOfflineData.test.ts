import { describe, it, expect, vi, afterEach } from 'vitest';
import { clearAllOfflineData } from '../../lib/hooks/useOfflineDraft';

function fakeIndexedDB(outcome: 'success' | 'error' | 'blocked') {
  const deleteDatabase = vi.fn((_name: string) => {
    const req: any = {};
    setTimeout(() => {
      if (outcome === 'success') req.onsuccess?.({});
      if (outcome === 'error') req.onerror?.({});
      if (outcome === 'blocked') req.onblocked?.({});
    }, 0);
    return req;
  });
  return { deleteDatabase };
}

describe('clearAllOfflineData', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('deletes the fts-offline draft database', async () => {
    const idb = fakeIndexedDB('success');
    vi.stubGlobal('indexedDB', idb);
    vi.stubGlobal('caches', { keys: vi.fn().mockResolvedValue([]), delete: vi.fn() });

    await clearAllOfflineData();

    expect(idb.deleteDatabase).toHaveBeenCalledWith('fts-offline');
  });

  it('deletes every Cache Storage entry, including ones from older service workers', async () => {
    vi.stubGlobal('indexedDB', fakeIndexedDB('success'));
    const del = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('caches', { keys: vi.fn().mockResolvedValue(['fts-v2', 'fts-static-v3']), delete: del });

    await clearAllOfflineData();

    expect(del).toHaveBeenCalledWith('fts-v2');
    expect(del).toHaveBeenCalledWith('fts-static-v3');
  });

  it('resolves (does not hang) when the delete is blocked by an open connection', async () => {
    vi.stubGlobal('indexedDB', fakeIndexedDB('blocked'));
    vi.stubGlobal('caches', { keys: vi.fn().mockResolvedValue([]), delete: vi.fn() });

    await expect(clearAllOfflineData()).resolves.toBeUndefined();
  });

  it('resolves when the delete errors', async () => {
    vi.stubGlobal('indexedDB', fakeIndexedDB('error'));
    vi.stubGlobal('caches', { keys: vi.fn().mockResolvedValue([]), delete: vi.fn() });

    await expect(clearAllOfflineData()).resolves.toBeUndefined();
  });

  it('does not throw when IndexedDB and Cache Storage are unavailable', async () => {
    vi.stubGlobal('indexedDB', undefined);
    vi.stubGlobal('caches', undefined);

    await expect(clearAllOfflineData()).resolves.toBeUndefined();
  });

  it('still clears caches when IndexedDB throws', async () => {
    vi.stubGlobal('indexedDB', {
      deleteDatabase: () => {
        throw new Error('SecurityError');
      },
    });
    const del = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('caches', { keys: vi.fn().mockResolvedValue(['x']), delete: del });

    await expect(clearAllOfflineData()).resolves.toBeUndefined();
    expect(del).toHaveBeenCalledWith('x');
  });
});
