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
    expect(requests.every((q) => q.cache === 'no-store' || q.cache === 'reload')).toBe(true);
  });

  it('install の取得: assets/ の下は reload、音声・index.html などは no-store', async () => {
    const listeners = new Map<string, Listener>();
    const requests: Request[] = [];
    const cacheObj = { put: async () => undefined };
    vi.stubGlobal('__MNW_VERSION__', 'v1');
    vi.stubGlobal('__MNW_FILES__', [
      'index.html',
      'assets/a.js',
      'assets/packs/p.js',
      'audio/a.mp3',
      'fonts/f.woff2',
    ]);
    vi.stubGlobal('self', {
      location: { origin: 'http://localhost' },
      registration: { scope: 'http://localhost/' },
      clients: { matchAll: async () => [] },
      skipWaiting: async () => undefined,
      addEventListener: (type: string, fn: Listener) => void listeners.set(type, fn),
    });
    vi.stubGlobal('caches', { delete: async () => true, open: async () => cacheObj });
    vi.stubGlobal('fetch', async (req: Request) => {
      requests.push(req);
      return new Response('x', { status: 200 });
    });
    await import('./sw');
    let pending: Promise<unknown> = Promise.resolve();
    listeners.get('install')?.({ waitUntil: (p) => void (pending = p) });
    await pending;
    const modes = Object.fromEntries(requests.map((q) => [new URL(q.url).pathname, q.cache]));
    expect(modes).toEqual({
      '/index.html': 'no-store',
      '/assets/a.js': 'reload',
      '/assets/packs/p.js': 'reload',
      '/audio/a.mp3': 'no-store',
      '/fonts/f.woff2': 'no-store',
    });
  });
});

type FetchEvent = {
  request: Request;
  respondWith(p: Response | Promise<Response>): void;
};

describe('Service Worker の fetch（照合）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /** 現在の版のキャッシュに cached を持つ SW を立て、fetch を投げる。match の呼び出しを記録する */
  async function setup(cached: Record<string, string>) {
    let fetchListener: ((e: FetchEvent) => void) | null = null;
    const matches: { url: string; options: Record<string, unknown> }[] = [];
    const networkUrls: string[] = [];
    vi.stubGlobal('__MNW_VERSION__', 'v1');
    vi.stubGlobal('__MNW_FILES__', []);
    vi.stubGlobal('self', {
      location: { origin: 'http://localhost' },
      registration: { scope: 'http://localhost/' },
      clients: { matchAll: async () => [] },
      skipWaiting: async () => undefined,
      addEventListener: (type: string, fn: (e: FetchEvent) => void) => {
        if (type === 'fetch') fetchListener = fn;
      },
    });
    vi.stubGlobal('caches', {
      keys: async () => [],
      match: async (url: string, options: Record<string, unknown>) => {
        if (!/__mnw-meta\.json|packs\.json/.test(url)) matches.push({ url, options });
        const body = options.cacheName === 'mnw-v1' ? cached[url] : undefined;
        return body === undefined ? undefined : new Response(body);
      },
    });
    vi.stubGlobal('fetch', async (req: Request) => {
      networkUrls.push(req.url);
      return new Response('network');
    });
    await import('./sw');
    async function send(url: string, mode: RequestMode = 'same-origin'): Promise<string> {
      const request = new Request(url, { mode: mode === 'navigate' ? undefined : mode });
      Object.defineProperty(request, 'mode', { value: mode });
      let result: Promise<Response> | Response | undefined;
      fetchListener?.({ request, respondWith: (p) => void (result = p) });
      return result ? (await result).text() : '(passthrough)';
    }
    return { send, matches, networkUrls };
  }

  it('クエリ文字列が無い URL は ignoreSearch を付けず、あれば付ける', async () => {
    const t = await setup({ 'http://localhost/a.js': 'A' });
    expect(await t.send('http://localhost/a.js')).toBe('A');
    expect(
      t.matches.find((m) => m.options.cacheName === 'mnw-v1')?.options.ignoreSearch,
    ).toBeUndefined();
    t.matches.length = 0;
    await t.send('http://localhost/a.js?v=1');
    expect(t.matches.find((m) => m.options.cacheName === 'mnw-v1')?.options.ignoreSearch).toBe(
      true,
    );
    // 「?」だけの URL は search が空: 付けない
    t.matches.length = 0;
    await t.send('http://localhost/a.js?');
    expect(
      t.matches.find((m) => m.options.cacheName === 'mnw-v1')?.options.ignoreSearch,
    ).toBeUndefined();
  });

  it('今の版に index.html が無いナビゲーションは、lookup(url) を経て fetch に進む', async () => {
    const t = await setup({});
    expect(await t.send('http://localhost/learn/home', 'navigate')).toBe('network');
    expect([...new Set(t.matches.map((m) => m.url))]).toEqual([
      'http://localhost/index.html',
      'http://localhost/learn/home',
    ]);
    expect(t.networkUrls).toEqual(['http://localhost/learn/home']);
  });

  it('index.html があれば、画面へのナビゲーションはそれを返す', async () => {
    const t = await setup({ 'http://localhost/index.html': 'INDEX' });
    expect(await t.send('http://localhost/learn/home', 'navigate')).toBe('INDEX');
  });

  it('拡張子付きのファイルへのナビゲーションは、index.html を探さずその URL を探す', async () => {
    const t = await setup({ 'http://localhost/doc/a.pdf': 'PDF' });
    expect(await t.send('http://localhost/doc/a.pdf', 'navigate')).toBe('PDF');
    expect([...new Set(t.matches.map((m) => m.url))]).toEqual(['http://localhost/doc/a.pdf']);
  });
});
