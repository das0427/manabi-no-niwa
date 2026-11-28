import { afterEach, describe, expect, it, vi } from 'vitest';

type Listener = (event: { waitUntil(p: Promise<unknown>): void }) => void;

describe('Service Worker の precache', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('install の取得は cache: no-store で呼ぶ（HTTP キャッシュに書かない）', async () => {
    const listeners = new Map<string, Listener>();
    const requests: Request[] = [];
    const store = new Map<string, Response>();
    const cacheObj = {
      put: async (key: string, res: Response) => void store.set(key, res),
    };
    vi.stubGlobal('__MNW_VERSION__', 'v1');
    vi.stubGlobal('__MNW_FILES__', ['index.html', 'assets/a.js']);
    vi.stubGlobal('self', {
      location: { origin: 'http://localhost' },
      registration: { scope: 'http://localhost/' },
      clients: { matchAll: async () => [] },
      skipWaiting: async () => undefined,
      addEventListener: (type: string, fn: Listener) => void listeners.set(type, fn),
    });
    vi.stubGlobal('caches', {
      delete: async () => true,
      open: async () => cacheObj,
    });
    vi.stubGlobal('fetch', async (req: Request) => {
      requests.push(req);
      return new Response('x', { status: 200 });
    });

    await import('./sw');
    let pending: Promise<unknown> = Promise.resolve();
    listeners.get('install')?.({ waitUntil: (p) => void (pending = p) });
    await pending;

    expect(requests.length).toBe(2);
    expect(requests.every((q) => q.cache === 'no-store')).toBe(true);
  });
});
