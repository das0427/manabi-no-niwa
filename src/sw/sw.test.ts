import { afterEach, describe, expect, it, vi } from 'vitest';

type Listener = (event: { waitUntil(p: Promise<unknown>): void }) => void;

describe('Service Worker の precache', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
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

describe('Service Worker の install（使い回しの条件）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const FILES = ['index.html', 'audio/a.mp3', 'audio/b.mp3'];

  /** hashes を __MNW_HASHES__ として渡して install を流し、取得した URL と caches の呼び出しを返す */
  async function install(hashes: string | undefined, options: { subtle?: boolean } = {}) {
    const listeners = new Map<string, Listener>();
    const fetched: string[] = [];
    const calls: string[] = [];
    const cacheObj = { put: async () => undefined };
    vi.stubGlobal('__MNW_VERSION__', 'v1');
    vi.stubGlobal('__MNW_FILES__', FILES);
    if (hashes !== undefined) vi.stubGlobal('__MNW_HASHES__', hashes);
    if (options.subtle === false) vi.stubGlobal('crypto', {});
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
      keys: async () => {
        calls.push('keys');
        return [];
      },
      match: async () => {
        calls.push('match');
        return undefined;
      },
    });
    vi.stubGlobal('fetch', async (req: Request) => {
      fetched.push(new URL(req.url).pathname);
      return new Response('x', { status: 200 });
    });
    await import('./sw');
    let pending: Promise<unknown> = Promise.resolve();
    listeners.get('install')?.({ waitUntil: (p) => void (pending = p) });
    await pending;
    return { fetched: fetched.sort(), calls };
  }

  const ALL = ['/audio/a.mp3', '/audio/b.mp3', '/index.html'];
  const hex = (n: number) => 'ab'.repeat(8).repeat(n);

  it('__MNW_HASHES__ が無いときは、全件を取得し、caches.keys・caches.match を呼ばない', async () => {
    const r = await install(undefined);
    expect(r.fetched).toEqual(ALL);
    expect(r.calls).toEqual([]);
  });

  it('空・長さが違う・16進でない・大文字のときも同じ', async () => {
    for (const bad of ['', hex(2), hex(4), 'zz'.repeat(24), 'AB'.repeat(24)]) {
      const r = await install(bad);
      expect(r.fetched).toEqual(ALL);
      expect(r.calls).toEqual([]);
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it('crypto.subtle が無いときも同じ', async () => {
    const r = await install(hex(3), { subtle: false });
    expect(r.fetched).toEqual(ALL);
    expect(r.calls).toEqual([]);
  });

  it('hash が正しい形なら、写し元の候補を調べる（caches.keys を呼ぶ）。無ければ全件を取得する', async () => {
    const r = await install(hex(3));
    expect(r.fetched).toEqual(ALL);
    expect(r.calls).toEqual(['keys']);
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
        // 実際の Cache API と同じく、#fragment は照合に使わず、ignoreSearch のときだけクエリを無視する
        let key = url.split('#')[0] ?? url;
        if (options.ignoreSearch) key = key.split('?')[0] ?? key;
        const body = options.cacheName === 'mnw-v1' ? cached[key] : undefined;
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
  });

  it('「?」だけの URL は ignoreSearch を付けて照合し、キャッシュの中身が返る', async () => {
    const t = await setup({ 'http://localhost/a.js': 'A' });
    expect(await t.send('http://localhost/a.js?')).toBe('A');
    expect(t.matches.find((m) => m.options.cacheName === 'mnw-v1')?.options.ignoreSearch).toBe(
      true,
    );
  });

  it('#fragment の中の「?」には ignoreSearch を付けず、キャッシュの中身が返る', async () => {
    const t = await setup({ 'http://localhost/a.js': 'A' });
    expect(await t.send('http://localhost/a.js#/x?y=1')).toBe('A');
    expect(
      t.matches.find((m) => m.options.cacheName === 'mnw-v1')?.options.ignoreSearch,
    ).toBeUndefined();
  });

  it('どのキャッシュにも index.html が無いナビゲーションは、lookup(url) を経て fetch に進む', async () => {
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
