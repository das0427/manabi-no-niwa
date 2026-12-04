// @vitest-environment node
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { renderServiceWorker, transpileServiceWorker } from './vite-plugin-precache.ts';

/**
 * 生成される sw.js を、メモリ上の簡易な CacheStorage と self で実際に動かして、
 * キャッシュの整理（activate）の挙動を確認する。
 */

const SCOPE = 'http://127.0.0.1:1/';
const META_URL = `${SCOPE}__mnw-meta.json`;
const MIN = 60_000;

type Handler = (event: unknown) => void;

type MatchCall = { url: string; ignoreSearch: boolean; ignoreVary: boolean; cacheName?: string };
type StoredEntry = { text: string; status: number; headers: [string, string][] };

function createFakeCaches() {
  const calls: MatchCall[] = [];
  /** open した名前の記録 */
  const opens: string[] = [];
  /** put の記録（キャッシュ名と URL。fromMatch は、受け取った応答が match の返した物そのものか） */
  const puts: { cacheName: string; url: string; fromMatch: boolean }[] = [];
  /** match が返した応答（put で受け取った物と同じかを見るため） */
  const returned = new Set<Response>();
  const counts = { keys: 0 };
  /** match が例外を投げる cacheName（読み出しの失敗を作る） */
  const failMatch = new Set<string>();
  const store = new Map<string, Map<string, StoredEntry>>();
  const cacheObject = (name: string) => ({
    async put(url: string, res: Response) {
      puts.push({ cacheName: name, url, fromMatch: returned.has(res) });
      store.get(name)?.set(url, {
        text: await res.text(),
        status: res.status,
        headers: [...res.headers.entries()],
      });
    },
  });
  const stripSearch = (u: string) => u.split('?')[0] ?? u;
  return {
    store,
    calls,
    opens,
    puts,
    counts,
    failMatch,
    api: {
      async open(name: string) {
        opens.push(name);
        if (!store.has(name)) store.set(name, new Map());
        return cacheObject(name);
      },
      async delete(name: string) {
        return store.delete(name);
      },
      async keys() {
        counts.keys++;
        return [...store.keys()];
      },
      async match(
        url: string,
        options?: { cacheName?: string; ignoreSearch?: boolean; ignoreVary?: boolean },
      ) {
        const ignoreSearch = options?.ignoreSearch === true;
        calls.push({
          url,
          ignoreSearch,
          ignoreVary: options?.ignoreVary === true,
          cacheName: options?.cacheName,
        });
        if (options?.cacheName && failMatch.has(options.cacheName)) throw new Error('match failed');
        const names = options?.cacheName ? [options.cacheName] : [...store.keys()];
        for (const n of names) {
          const entries = store.get(n);
          if (!entries) continue;
          let hit = entries.get(url);
          if (!hit && ignoreSearch) {
            const key = stripSearch(url);
            for (const [k, v] of entries) if (stripSearch(k) === key) hit = v;
          }
          if (hit) {
            const res = new Response(hit.text, { status: hit.status, headers: hit.headers });
            returned.add(res);
            return res;
          }
        }
        return undefined;
      },
    },
  };
}

async function runSw(
  version: string,
  files: string[],
  fake: ReturnType<typeof createFakeCaches>,
  fetchImpl: (req: Request | string) => Promise<Response> = async () => new Response('body'),
  hashes: readonly string[] = [],
) {
  const handlers = new Map<string, Handler>();
  const self = {
    location: { origin: 'http://127.0.0.1:1' },
    registration: { scope: SCOPE },
    clients: { matchAll: async () => [] },
    skipWaiting: async () => undefined,
    addEventListener: (type: string, fn: Handler) => handlers.set(type, fn),
  };
  const code = renderServiceWorker(await transpileServiceWorker(), version, files, hashes);
  new Function('self', 'caches', 'fetch', code)(self, fake.api, fetchImpl);
  const fire = async (type: string) => {
    const waits: Promise<unknown>[] = [];
    handlers.get(type)?.({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  };
  /** fetch イベントを送る。SW が respondWith しなければ null（ブラウザがそのままネットワークへ） */
  const request = async (path: string, headers: Record<string, string> = {}) => {
    let responded: Promise<Response> | null = null;
    handlers.get('fetch')?.({
      request: new Request(`${SCOPE}${path}`, { headers }),
      respondWith: (r: Response | Promise<Response>) => {
        responded = Promise.resolve(r);
      },
    });
    const res = responded === null ? null : await (responded as Promise<Response>);
    return res === null ? null : { status: res.status, text: await res.text() };
  };
  /** 画面へのナビゲーション（mode が 'navigate' の要求）を送る */
  const navigate = async (path: string) => {
    let responded: Promise<Response> | null = null;
    handlers.get('fetch')?.({
      request: { method: 'GET', url: `${SCOPE}${path}`, mode: 'navigate', headers: new Headers() },
      respondWith: (r: Response | Promise<Response>) => {
        responded = Promise.resolve(r);
      },
    });
    const res = responded === null ? null : await (responded as Promise<Response>);
    return res === null ? null : { status: res.status, text: await res.text() };
  };
  return { fire, request, navigate };
}

async function seed(
  fake: ReturnType<typeof createFakeCaches>,
  name: string,
  meta: Record<string, unknown> | null,
) {
  const cache = await fake.api.open(name);
  await cache.put('http://127.0.0.1:1/index.html', new Response('x'));
  if (meta)
    await cache.put(
      META_URL,
      new Response(JSON.stringify({ version: name, fileCount: 1, ...meta })),
    );
}

describe('sw.js の install / activate（キャッシュの整理）', () => {
  it('install 中は作りかけの印（pending）を先に書き、完了すると完成記録に置き換える', async () => {
    const fake = createFakeCaches();
    const sw = await runSw('cur', ['index.html'], fake);
    await sw.fire('install');
    const meta = JSON.parse(fake.store.get('mnw-cur')?.get(META_URL)?.text ?? '{}') as {
      pending?: boolean;
      version?: string;
    };
    expect(meta.version).toBe('cur');
    expect(meta.pending).toBeUndefined();
    expect([...(fake.store.get('mnw-cur')?.keys() ?? [])].sort()).toEqual(
      ['http://127.0.0.1:1/index.html', META_URL].sort(),
    );
  });

  it('install が失敗したら、その版のキャッシュは残らない', async () => {
    const fake = createFakeCaches();
    const handlers = new Map<string, Handler>();
    const self = {
      location: { origin: 'http://127.0.0.1:1' },
      registration: { scope: SCOPE },
      clients: { matchAll: async () => [] },
      skipWaiting: async () => undefined,
      addEventListener: (type: string, fn: Handler) => handlers.set(type, fn),
    };
    const failing = async () => new Response('nope', { status: 404 });
    const code = renderServiceWorker(await transpileServiceWorker(), 'bad', ['index.html']);
    new Function('self', 'caches', 'fetch', code)(self, fake.api, failing);
    const waits: Promise<unknown>[] = [];
    handlers.get('install')?.({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await expect(Promise.all(waits)).rejects.toThrow();
    expect(fake.store.has('mnw-bad')).toBe(false);
  });

  it('activate: 現在と直前の版を残し、古い版を消す。作りかけ（10分以内）と、より新しい完成版は消さない', async () => {
    const fake = createFakeCaches();
    const now = Date.now();
    await seed(fake, 'mnw-oldest', { installedAt: 100 });
    await seed(fake, 'mnw-prev', { installedAt: 500 });
    await seed(fake, 'mnw-installing-fresh', { installedAt: now - 1 * MIN, pending: true });
    await seed(fake, 'mnw-installing-stale', { installedAt: now - 11 * MIN, pending: true });
    await seed(fake, 'mnw-newer-complete', { installedAt: now + 3_600_000 });
    await seed(fake, 'mnw-no-meta', null);
    await fake.api.open('other-cache');

    const sw = await runSw('cur', ['index.html'], fake);
    await sw.fire('install');
    await sw.fire('activate');

    expect([...fake.store.keys()].sort()).toEqual(
      ['mnw-cur', 'mnw-prev', 'mnw-installing-fresh', 'mnw-newer-complete', 'other-cache'].sort(),
    );
  });

  it('教材パックのキャッシュ（mnw-pack/…）は activate で消さず、「直前の版」にも選ばない', async () => {
    const fake = createFakeCaches();
    await seed(fake, 'mnw-prev', { installedAt: 500 });
    await seed(fake, 'mnw-oldest', { installedAt: 100 });
    // 完成記録の無い・古い記録のパックのキャッシュ（コアの規則なら消える形）
    await seed(fake, 'mnw-pack/g3-sansu@aaaa', null);
    await seed(fake, 'mnw-pack/g3-kokugo@bbbb', { installedAt: 900 });
    const sw = await runSw('cur', ['index.html'], fake);
    await sw.fire('install');
    await sw.fire('activate');
    expect([...fake.store.keys()].sort()).toEqual(
      ['mnw-cur', 'mnw-prev', 'mnw-pack/g3-sansu@aaaa', 'mnw-pack/g3-kokugo@bbbb'].sort(),
    );
  });

  it('作りかけの印のキャッシュは「直前の版」にならない', async () => {
    const fake = createFakeCaches();
    await seed(fake, 'mnw-done', { installedAt: 10 });
    // install 中のキャッシュ: installedAt は開始時刻（過去でも直前の版には選ばれない）
    await seed(fake, 'mnw-building', { installedAt: Date.now() - MIN, pending: true });
    const sw = await runSw('cur', ['index.html'], fake);
    await sw.fire('install');
    await sw.fire('activate');
    expect([...fake.store.keys()].sort()).toEqual(['mnw-building', 'mnw-cur', 'mnw-done']);
  });
});

describe('sw.js の fetch（教材パック）', () => {
  const PACK_FILE = 'assets/packs/g3-sansu/g3-sansu-1.js';
  const AUDIO = 'audio/g3-sansu/q1.mp3';

  async function setup() {
    const fake = createFakeCaches();
    const net: string[] = [];
    const sw = await runSw('cur', ['index.html', 'packs.json'], fake, async (req) => {
      const url = typeof req === 'string' ? req : req.url;
      net.push(url);
      if (url.endsWith('packs.json')) {
        return new Response(
          JSON.stringify({ 'g3-sansu': { files: [PACK_FILE, AUDIO], bytes: 2, hash: 'h2' } }),
        );
      }
      return new Response(`net:${url.slice(SCOPE.length)}`);
    });
    await sw.fire('install');
    net.length = 0;
    return { fake, sw, net };
  }

  it('コアの packs.json の hash に合うパックのキャッシュから返す（他の版より優先）', async () => {
    const { fake, sw, net } = await setup();
    await (
      await fake.api.open('mnw-pack/g3-sansu@h1')
    ).put(`${SCOPE}${AUDIO}`, new Response('old'));
    await (
      await fake.api.open('mnw-pack/g3-sansu@h2')
    ).put(`${SCOPE}${AUDIO}`, new Response('new'));
    expect(await sw.request(AUDIO)).toEqual({ status: 200, text: 'new' });
    expect(net).toEqual([]);
  });

  it('合う版が無ければ他の版のパック（旧タブ用）、どこにも無ければネットワーク', async () => {
    const { fake, sw, net } = await setup();
    await (
      await fake.api.open('mnw-pack/g3-sansu@h1')
    ).put(`${SCOPE}${PACK_FILE}`, new Response('old-chunk'));
    expect(await sw.request(PACK_FILE)).toEqual({ status: 200, text: 'old-chunk' });
    expect(await sw.request(AUDIO)).toEqual({ status: 200, text: `net:${AUDIO}` });
    expect(net).toEqual([`${SCOPE}${AUDIO}`]);
  });

  it('X-Mnw-Pack-Download: 1 の要求（パックの取得）はキャッシュを通さない（respondWith しない）', async () => {
    const { fake, sw } = await setup();
    await (
      await fake.api.open('mnw-pack/g3-sansu@h2')
    ).put(`${SCOPE}${AUDIO}`, new Response('new'));
    expect(await sw.request(AUDIO, { 'X-Mnw-Pack-Download': '1' })).toBeNull();
    expect(await sw.request('index.html', { 'X-Mnw-Pack-Download': '1' })).toBeNull();
    expect(await sw.request('index.html')).toMatchObject({ status: 200 });
  });
});

describe('sw.js の fetch（配信の更新の窓口 /__manabi/…）', () => {
  it('__manabi/update/status の GET は respondWith しない（null）。キャッシュに同じ URL があっても返さない', async () => {
    const fake = createFakeCaches();
    const sw = await runSw('cur', ['index.html'], fake);
    await sw.fire('install');
    // キャッシュに同じ URL があっても、返さない
    await (
      await fake.api.open('mnw-cur')
    ).put(`${SCOPE}__manabi/update/status`, new Response('cached'));
    expect(await sw.request('__manabi/update/status')).toBeNull();
    expect(await sw.request('__manabi/update/status?x=1')).toBeNull();
    expect(await sw.request('__manabi/health')).toBeNull();
  });

  it('ほかの要求は今までどおり（index.html はキャッシュから、__manabi に似た名前は素通しにしない）', async () => {
    const fake = createFakeCaches();
    const sw = await runSw('cur', ['index.html'], fake);
    await sw.fire('install');
    expect(await sw.request('index.html')).toMatchObject({ status: 200 });
    expect(await sw.request('x/__manabi/update/status')).toMatchObject({ status: 200 });
    expect(await sw.request('__manabi-note.txt')).toMatchObject({ status: 200 });
  });
});

describe('sw.js の fetch（照合の軽さ）', () => {
  const AUDIO = 'audio/g3-sansu/q1.mp3';

  async function setup() {
    const fake = createFakeCaches();
    const net: string[] = [];
    const sw = await runSw('cur', ['index.html', 'packs.json', 'a.js'], fake, async (req) => {
      const url = typeof req === 'string' ? req : req.url;
      net.push(url);
      if (url.endsWith('packs.json')) {
        return new Response(
          JSON.stringify({ 'g3-sansu': { files: [AUDIO], bytes: 1, hash: 'h2' } }),
        );
      }
      return new Response(url.endsWith('index.html') ? 'index' : `net:${url.slice(SCOPE.length)}`);
    });
    await sw.fire('install');
    net.length = 0;
    fake.calls.length = 0;
    return { fake, sw, net };
  }

  it('search の無い URL は ignoreSearch なしで照合する', async () => {
    const { fake, sw } = await setup();
    expect(await sw.request('a.js')).toEqual({ status: 200, text: 'net:a.js' });
    expect(fake.calls.length).toBeGreaterThan(0);
    expect(fake.calls.every((c) => !c.ignoreSearch)).toBe(true);
  });

  it('search のある URL は ignoreSearch 付きで照合する（?v=1 でも同じファイルに当たる）', async () => {
    const { fake, sw, net } = await setup();
    expect(await sw.request('a.js?v=1')).toEqual({ status: 200, text: 'net:a.js' });
    expect(net).toEqual([]);
    expect(fake.calls.length).toBeGreaterThan(0);
    expect(fake.calls.every((c) => c.ignoreSearch)).toBe(true);
  });

  it('根の URL（と ?retired=1）へのナビゲーションは、パックのキャッシュを探す前に index.html を返す', async () => {
    const { fake, sw, net } = await setup();
    await (await fake.api.open('mnw-pack/g3-sansu@h2')).put(`${SCOPE}${AUDIO}`, new Response('p'));
    for (const path of ['', '?retired=1', 'home']) {
      fake.calls.length = 0;
      expect(await sw.navigate(path)).toEqual({ status: 200, text: 'index' });
      expect(fake.calls.map((c) => c.url)).toEqual([`${SCOPE}index.html`]);
    }
    expect(net).toEqual([]);
  });

  it('旧タブが他の版のパックを読む流れは今までどおり働く。外れたら照合し直さず fetch へ', async () => {
    const { fake, sw, net } = await setup();
    await (
      await fake.api.open('mnw-pack/g3-sansu@h1')
    ).put(`${SCOPE}other.bin`, new Response('old'));
    expect(await sw.request('other.bin')).toEqual({ status: 200, text: 'old' });
    fake.calls.length = 0;
    expect(await sw.request('audio/none.mp3')).toEqual({ status: 200, text: 'net:audio/none.mp3' });
    expect(net).toEqual([`${SCOPE}audio/none.mp3`]);
    // 現在の版 → パック（他の版）の順に 1 回ずつ。ignoreSearch 付きの照合し直しはない
    expect(fake.calls.map((c) => c.cacheName)).toEqual(['mnw-cur', 'mnw-pack/g3-sansu@h1']);
    expect(fake.calls.every((c) => !c.ignoreSearch)).toBe(true);
  });
});

describe('sw.js の install（audio/ の使い回し）', () => {
  const sha16 = (text: string): string =>
    createHash('sha256').update(text).digest('hex').slice(0, 16);
  const A = 'audio/a.mp3';
  const B = 'audio/b.mp3';

  /** 完成した（pending でない）コアのキャッシュを、files（パス → 本文）つきで作る */
  async function seedCore(
    fake: ReturnType<typeof createFakeCaches>,
    name: string,
    installedAt: number,
    files: Record<string, string>,
    extra: Record<string, unknown> = {},
  ) {
    const cache = await fake.api.open(name);
    for (const [p, text] of Object.entries(files)) {
      await cache.put(
        `${SCOPE}${p}`,
        new Response(text, { headers: { 'Content-Type': 'audio/mpeg', 'X-Origin': name } }),
      );
    }
    await cache.put(
      META_URL,
      new Response(JSON.stringify({ version: name, fileCount: 1, installedAt, ...extra })),
    );
    fake.opens.length = 0;
    fake.puts.length = 0;
    fake.calls.length = 0;
  }

  /** 配信の代わり。取得した URL（scope からの相対パス）を net に記録する */
  function network(body: (rel: string) => string = (rel) => `net:${rel}`) {
    const net: string[] = [];
    const fetchImpl = async (req: Request | string) => {
      const url = typeof req === 'string' ? req : req.url;
      net.push(url.slice(SCOPE.length));
      return new Response(body(url.slice(SCOPE.length)));
    };
    return { net, fetchImpl };
  }

  const metaOf = (fake: ReturnType<typeof createFakeCaches>, name: string) =>
    JSON.parse(fake.store.get(name)?.get(META_URL)?.text ?? '{}') as Record<string, unknown>;

  it('直前の版に同じ本文の audio があれば、取得せずに写す。本文と見出しが写り、reused に数える', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-prev', 100, { [A]: 'sound-a' });
    const { net, fetchImpl } = network();
    const files = ['index.html', A];
    const hashes = [sha16('index'), sha16('sound-a')];
    const sw = await runSw('cur', files, fake, fetchImpl, hashes);
    await sw.fire('install');
    expect(net).toEqual(['index.html']);
    const copied = fake.store.get('mnw-cur')?.get(`${SCOPE}${A}`);
    expect(copied?.text).toBe('sound-a');
    expect(Object.fromEntries(copied?.headers ?? [])).toMatchObject({
      'content-type': 'audio/mpeg',
      'x-origin': 'mnw-prev',
    });
    expect(metaOf(fake, 'mnw-cur')).toMatchObject({ reused: 1, fetched: 1 });
    expect(typeof metaOf(fake, 'mnw-cur').ms).toBe('number');
    // 入れたのは、match が返した応答そのもの（作り直さない。見出しや状態を落とさず、本文を 2 回持たない）
    const putOfA = fake.puts.filter((p) => p.cacheName === 'mnw-cur' && p.url === `${SCOPE}${A}`);
    expect(putOfA).toHaveLength(1);
    expect(putOfA[0]?.fromMatch).toBe(true);
  });

  it('写し元の照合は ignoreVary 付き（Vary のある応答でも当たる）', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-prev', 100, { [A]: 'sound-a' });
    const { fetchImpl } = network();
    const sw = await runSw('cur', [A], fake, fetchImpl, [sha16('sound-a')]);
    await sw.fire('install');
    const fromSource = fake.calls.filter(
      (c) => c.cacheName === 'mnw-prev' && c.url === `${SCOPE}${A}`,
    );
    expect(fromSource.length).toBeGreaterThan(0);
    expect(fromSource.every((c) => c.ignoreVary)).toBe(true);
  });

  it('写し元が 2 つあるときは新しい方から試し、そこに無ければ次を試す', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-old', 100, { [A]: 'stale-a', [B]: 'sound-b' });
    await seedCore(fake, 'mnw-new', 200, { [A]: 'sound-a' });
    const { net, fetchImpl } = network();
    const sw = await runSw('cur', [A, B], fake, fetchImpl, [sha16('sound-a'), sha16('sound-b')]);
    await sw.fire('install');
    expect(net).toEqual([]);
    expect(fake.store.get('mnw-cur')?.get(`${SCOPE}${A}`)?.text).toBe('sound-a');
    expect(fake.store.get('mnw-cur')?.get(`${SCOPE}${B}`)?.text).toBe('sound-b');
    const order = (rel: string) =>
      fake.calls.filter((c) => c.url === `${SCOPE}${rel}`).map((c) => c.cacheName);
    expect(order(A)).toEqual(['mnw-new']);
    expect(order(B)).toEqual(['mnw-new', 'mnw-old']);
    expect(metaOf(fake, 'mnw-cur')).toMatchObject({ reused: 2, fetched: 0 });
  });

  it('写し元の順は installedAt の新しい順（作った順や caches.keys の順ではない）', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-mid', 150, { [A]: 'stale-1' });
    await seedCore(fake, 'mnw-top', 300, { [A]: 'stale-2' });
    await seedCore(fake, 'mnw-low', 100, { [A]: 'stale-3' });
    const { net, fetchImpl } = network();
    const sw = await runSw('cur', [A], fake, fetchImpl, [sha16('sound-a')]);
    await sw.fire('install');
    expect(net).toEqual([A]);
    const order = fake.calls
      .filter((c) => c.url === `${SCOPE}${A}` && c.cacheName !== undefined)
      .map((c) => c.cacheName);
    expect(order).toEqual(['mnw-top', 'mnw-mid', 'mnw-low']);
  });

  it('本文が違えば、その 1 件だけを配信から取る', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-prev', 100, { [A]: 'changed', [B]: 'sound-b' });
    const { net, fetchImpl } = network();
    const sw = await runSw('cur', [A, B], fake, fetchImpl, [sha16('sound-a'), sha16('sound-b')]);
    await sw.fire('install');
    expect(net).toEqual([A]);
    expect(fake.store.get('mnw-cur')?.get(`${SCOPE}${A}`)?.text).toBe(`net:${A}`);
    expect(metaOf(fake, 'mnw-cur')).toMatchObject({ reused: 1, fetched: 1 });
    // 写し先への put は、取得の分の 1 回だけ（確かめる前に写し元の応答を入れない）
    const putOfA = fake.puts.filter((p) => p.cacheName === 'mnw-cur' && p.url === `${SCOPE}${A}`);
    expect(putOfA).toHaveLength(1);
    expect(putOfA[0]?.fromMatch).toBe(false);
  });

  it('写し元が install の途中で消えた（match が undefined）ときは、配信から取る', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-prev', 100, { [A]: 'sound-a' });
    const original = fake.api.match;
    fake.api.match = async (url, options) => {
      if (options?.cacheName === 'mnw-prev' && url === `${SCOPE}${A}`)
        fake.store.delete('mnw-prev');
      return original(url, options);
    };
    const { net, fetchImpl } = network();
    const sw = await runSw('cur', [A], fake, fetchImpl, [sha16('sound-a')]);
    await sw.fire('install');
    expect(net).toEqual([A]);
    expect(fake.store.get('mnw-cur')?.get(`${SCOPE}${A}`)?.text).toBe(`net:${A}`);
    expect(fake.opens).toEqual(['mnw-cur']);
    expect(metaOf(fake, 'mnw-cur')).toMatchObject({ reused: 0, fetched: 1 });
  });

  it('写し元の応答が 200 でない（206）ときは、本文が合っていても配信から取る', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-prev', 100, {});
    await (
      await fake.api.open('mnw-prev')
    ).put(`${SCOPE}${A}`, new Response('sound-a', { status: 206 }));
    const { net, fetchImpl } = network();
    const sw = await runSw('cur', [A], fake, fetchImpl, [sha16('sound-a')]);
    await sw.fire('install');
    expect(net).toEqual([A]);
    expect(fake.store.get('mnw-cur')?.get(`${SCOPE}${A}`)?.status).toBe(200);
    expect(metaOf(fake, 'mnw-cur')).toMatchObject({ reused: 0, fetched: 1 });
  });

  it('audio/ 以外は、同じ本文でも配信から取る', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-prev', 100, {
      'index.html': 'index',
      'assets/a.js': 'code',
      'fonts/f.woff2': 'font',
      [A]: 'sound-a',
    });
    const { net, fetchImpl } = network();
    const files = ['assets/a.js', A, 'fonts/f.woff2', 'index.html'];
    const hashes = ['code', 'sound-a', 'font', 'index'].map(sha16);
    const sw = await runSw('cur', files, fake, fetchImpl, hashes);
    await sw.fire('install');
    expect(net.sort()).toEqual(['assets/a.js', 'fonts/f.woff2', 'index.html']);
    expect(metaOf(fake, 'mnw-cur')).toMatchObject({ reused: 1, fetched: 3 });
  });

  it('作りかけ（pending）のキャッシュは写し元に使わない', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-building', 100, { [A]: 'sound-a' }, { pending: true });
    const { net, fetchImpl } = network();
    const sw = await runSw('cur', [A], fake, fetchImpl, [sha16('sound-a')]);
    await sw.fire('install');
    expect(net).toEqual([A]);
    expect(fake.calls.some((c) => c.cacheName === 'mnw-building' && c.url === `${SCOPE}${A}`)).toBe(
      false,
    );
  });

  it('教材パックのキャッシュ（mnw-pack/…）は写し元に使わない', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-pack/g3-sansu@h1', 100, { [A]: 'sound-a' });
    const { net, fetchImpl } = network();
    const sw = await runSw('cur', [A], fake, fetchImpl, [sha16('sound-a')]);
    await sw.fire('install');
    expect(net).toEqual([A]);
  });

  it('hash が無い（空）ときは全件を取得し、caches.keys も caches.match も呼ばない', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-prev', 100, { [A]: 'sound-a' });
    const { net, fetchImpl } = network();
    const sw = await runSw('cur', ['index.html', A], fake, fetchImpl, []);
    await sw.fire('install');
    expect(net).toEqual(['index.html', A]);
    expect(fake.counts.keys).toBe(0);
    expect(fake.calls.filter((c) => c.cacheName === 'mnw-prev')).toEqual([]);
  });

  it('hash の数が一覧と違うときも同じ（空の __MNW_HASHES__ になり、全件を取得する）', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-prev', 100, { [A]: 'sound-a' });
    const { net, fetchImpl } = network();
    const sw = await runSw('cur', ['index.html', A], fake, fetchImpl, [sha16('sound-a')]);
    await sw.fire('install');
    expect(net).toEqual(['index.html', A]);
    expect(fake.counts.keys).toBe(0);
  });

  it('写し元の読み出しで例外が出ても、そのファイルは配信から取る', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-prev', 100, { [A]: 'sound-a' });
    fake.failMatch.add('mnw-prev');
    // 完成記録の読み出しも同じ cacheName の match なので、写し元の候補が空になる経路でもある
    const { net, fetchImpl } = network();
    const sw = await runSw('cur', [A], fake, fetchImpl, [sha16('sound-a')]);
    await sw.fire('install');
    expect(net).toEqual([A]);
    expect(fake.store.get('mnw-cur')?.get(`${SCOPE}${A}`)?.text).toBe(`net:${A}`);
  });

  it('候補の完成記録は読めるが、audio の読み出しだけ例外のときも、取得に回って完成する', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-prev', 100, { [A]: 'sound-a' });
    const original = fake.api.match;
    fake.api.match = async (url, options) => {
      if (options?.cacheName === 'mnw-prev' && url === `${SCOPE}${A}`) throw new Error('read');
      return original(url, options);
    };
    const { net, fetchImpl } = network();
    const sw = await runSw('cur', [A], fake, fetchImpl, [sha16('sound-a')]);
    await sw.fire('install');
    expect(net).toEqual([A]);
    expect(metaOf(fake, 'mnw-cur')).toMatchObject({ reused: 0, fetched: 1 });
  });

  it('取得の失敗で install が失敗し、自分のキャッシュは消え、写し元は中身ごと残る', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-prev', 100, { [A]: 'sound-a' });
    const before = [...(fake.store.get('mnw-prev')?.entries() ?? [])];
    const failing = async (req: Request | string) => {
      const url = typeof req === 'string' ? req : req.url;
      return url.endsWith('index.html') ? new Response('no', { status: 404 }) : new Response('x');
    };
    const sw = await runSw(
      'bad',
      ['index.html', A],
      fake,
      failing,
      ['index', 'sound-a'].map(sha16),
    );
    await expect(sw.fire('install')).rejects.toThrow();
    expect(fake.store.has('mnw-bad')).toBe(false);
    expect([...(fake.store.get('mnw-prev')?.entries() ?? [])]).toEqual(before);
  });

  it('写し元の照合に ignoreSearch は付けず、写し元を open も put もしない', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-prev', 100, { [A]: 'sound-a' });
    const { fetchImpl } = network();
    const sw = await runSw(
      'cur',
      ['index.html', A],
      fake,
      fetchImpl,
      ['index', 'sound-a'].map(sha16),
    );
    await sw.fire('install');
    const fromSource = fake.calls.filter((c) => c.cacheName === 'mnw-prev');
    expect(fromSource.length).toBeGreaterThan(0);
    expect(fromSource.every((c) => !c.ignoreSearch)).toBe(true);
    expect(fake.opens).toEqual(['mnw-cur']);
    expect(fake.puts.every((p) => p.cacheName === 'mnw-cur')).toBe(true);
  });

  it('写したあとの activate は、今までどおり直前の版を残して古い版を消す', async () => {
    const fake = createFakeCaches();
    await seedCore(fake, 'mnw-oldest', 50, { [A]: 'sound-a' });
    await seedCore(fake, 'mnw-prev', 100, { [A]: 'sound-a' });
    const { fetchImpl } = network();
    const sw = await runSw('cur', [A], fake, fetchImpl, [sha16('sound-a')]);
    await sw.fire('install');
    await sw.fire('activate');
    expect([...fake.store.keys()].sort()).toEqual(['mnw-cur', 'mnw-prev']);
    expect(fake.store.get('mnw-cur')?.get(`${SCOPE}${A}`)?.text).toBe('sound-a');
  });
});
