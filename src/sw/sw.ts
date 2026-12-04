/**
 * まなびのにわ Service Worker（ソース）。
 *
 * ビルド時に scripts/vite-plugin-precache.ts が次の 3 つの定数を先頭に付けて dist/sw.js を作る:
 *   __MNW_VERSION__ : 版ID（dist の全ファイルの内容ハッシュ + このソースのハッシュ）
 *   __MNW_FILES__   : プリキャッシュするファイルの一覧（sw.js 自身と .map を除く。scope からの相対パス）
 *   __MNW_HASHES__  : 一覧の各ファイルの内容の sha256 の先頭 16 桁を、一覧と同じ順に並べた 1 つの文字列（使い回しの照合用）
 * このファイルは import を持たない 1 ファイルとして変換される（型の import は除去される）。
 *
 * 方針（docs/architecture.md 7章）:
 *  - install: 版ごとのキャッシュ `mnw-<版ID>` に全件を取得。1 件でも失敗したら install 失敗（半端な版を使わない）
 *    ただし audio/ の下は、自分以外の完成したコアのキャッシュ（`mnw-pack/` を除く `mnw-*`。完成の新しい順）に、
 *    同じパスで sha256 が __MNW_HASHES__ と合うファイルがあれば、配信から取らずにそのまま写す
 *    （写し元は読むだけ。caches.open は呼ばず、消さない）。
 *    写せない理由が何であっても（定数 REUSE_ENABLED が偽・hash が無い・crypto.subtle が無い・写し元が無い・合わない）、
 *    そのファイルは今までどおり配信から取る。assets/ と index.html などは常に配信から取る
 *  - activate: 現在と「直前の版」以外の `mnw-*` を削除。clients.claim() は使わない
 *  - fetch: 同一オリジンの GET のみ。現在の版 → 直前の版 → ネットワーク。画面へのナビゲーションは、その URL を探す前に
 *    index.html を探し、あればそれを返す（照合は、URL にクエリ文字列（?…）があるときだけ ignoreSearch を付ける。
 *    外れても付け直して探さない。ignoreSearch を付けると 1 回 20ms 前後かかる。準備済みのキャッシュで測った値）
 *  - message: SKIP_WAITING / GET_VERSION
 *
 * 教材パック（docs/expansion/architecture.md 6.3、R#4 R#26）:
 *  - パックのキャッシュ `mnw-pack/<packId>@<hash>` はページが作る（src/core/offline/packs.ts）。
 *    install はコアだけで完了し、cleanupCaches・「直前の版」の判定はパックのキャッシュを対象にしない。
 *  - fetch: コア → 直前のコア → パックのキャッシュ（コアの packs.json の hash に合うもの → 他の版）→ ネットワーク。
 *    他の版のパックも探すのは、更新前の画面（旧タブ）が自分の版のパックを読めるようにするため。
 *    版の違うパックを開かない判断はページ側（src/packs/loader.ts）で行う。
 *  - 要求ヘッダー X-Mnw-Pack-Download: 1 の要求（パックの取得）は、キャッシュを通さずネットワークへ。
 *
 * 配信の更新の窓口（docs/expansion/updater-design.md 6.6）:
 *  - fetch: scope からの相対パスが `__manabi/` で始まる要求は respondWith しない（キャッシュを通さず配信へ）。
 */
import type { ClientToSwMessage, PrecacheProgressMessage, VersionReplyMessage } from './protocol';

declare const __MNW_VERSION__: string;
declare const __MNW_FILES__: readonly string[];
declare const __MNW_HASHES__: string | undefined;

// DOM ライブラリと WebWorker ライブラリは同時に使えないため、必要な分だけの型をここで定義する。
interface SwExtendableEvent extends Event {
  waitUntil(promise: Promise<unknown>): void;
}
interface SwFetchEvent extends SwExtendableEvent {
  readonly request: Request;
  respondWith(response: Response | Promise<Response>): void;
}
interface SwMessageEvent extends SwExtendableEvent {
  readonly data: unknown;
  readonly ports: readonly MessagePort[];
  readonly source: { postMessage(message: unknown): void } | null;
}
interface SwClientLike {
  postMessage(message: unknown): void;
}
interface SwScope {
  readonly location: { readonly origin: string };
  readonly registration: { readonly scope: string };
  readonly clients: {
    matchAll(options: {
      includeUncontrolled: boolean;
      type: 'window';
    }): Promise<readonly SwClientLike[]>;
  };
  skipWaiting(): Promise<void>;
  addEventListener(
    type: 'install' | 'activate',
    listener: (event: SwExtendableEvent) => void,
  ): void;
  addEventListener(type: 'fetch', listener: (event: SwFetchEvent) => void): void;
  addEventListener(type: 'message', listener: (event: SwMessageEvent) => void): void;
}

const sw = self as unknown as SwScope;

const VERSION: string = __MNW_VERSION__;
const FILES: readonly string[] = __MNW_FILES__;
/** 使い回しを止めるための定数。偽にすると、すべて配信から取る（戻すときは版の番号を上げて出す） */
const REUSE_ENABLED = true;
/** 使い回すファイルの範囲（scope からの相対パスの先頭）。assets/ は HTTP キャッシュの書き直しのため対象外 */
const REUSE_PREFIX = 'audio/';
/** __MNW_HASHES__ の 1 ファイルぶんの桁数 */
const HASH_LENGTH = 16;
const CACHE_PREFIX = 'mnw-';
const CACHE_NAME = CACHE_PREFIX + VERSION;
/** 教材パックのキャッシュ（`mnw-` で始まるが、コアのキャッシュではない） */
const PACK_CACHE_PREFIX = 'mnw-pack/';
const PACKS_INDEX_PATH = 'packs.json';
const PACK_DOWNLOAD_HEADER = 'x-mnw-pack-download';
/** 配信の窓口（serve.py の /__manabi/…）の、scope からの相対パスの先頭 */
const MANABI_API_PREFIX = '__manabi/';

/** コアの版のキャッシュか（パックのキャッシュ `mnw-pack/…` を除く） */
function isCoreCacheName(name: string): boolean {
  return name.startsWith(CACHE_PREFIX) && !name.startsWith(PACK_CACHE_PREFIX);
}
/** 版のキャッシュが完成したことを示す記録（最後に書く）。「直前の版」の判定にも使う */
const META_PATH = '__mnw-meta.json';
const CONCURRENCY = 6;
const FETCH_ATTEMPTS = 2;
const PROGRESS_INTERVAL_MS = 80;
/** 作りかけ（pending）のキャッシュを、他の版の activate で消さずに待つ時間 */
const PENDING_GRACE_MS = 10 * 60 * 1000;

/** pending は install 中（作りかけ）の印。installedAt は、pending のときは開始時刻、完成後は完成時刻 */
interface CacheMeta {
  version: string;
  installedAt: number;
  fileCount: number;
  pending?: boolean;
  /** 完成のときだけ: 写したファイルの数・配信から取ったファイルの数・install にかかった時間（ミリ秒） */
  reused?: number;
  fetched?: number;
  ms?: number;
}

function scopeUrl(path: string): string {
  return new URL(path, sw.registration.scope).href;
}

async function broadcast(message: PrecacheProgressMessage): Promise<void> {
  try {
    const clients = await sw.clients.matchAll({ includeUncontrolled: true, type: 'window' });
    for (const client of clients) client.postMessage(message);
  } catch {
    // 画面への通知は失敗しても準備そのものには影響しない
  }
}

/**
 * 取得のときの HTTP キャッシュの扱い（src/core/offline/packs.ts の fetchCacheMode と同じ規則。
 * この SW は import を持たない 1 ファイルのため、同じ規則を 2 か所に書いて試験で両方を確かめる）。
 *  - assets/ の下: 'reload'。serve.py は /assets/ を immutable・1 年で返し、assets/packs/ や
 *    assets/pack-runtime.js は版が変わっても名前が同じ。'no-store' だと HTTP キャッシュの古い
 *    ものが残るので、取得は最新を取り、HTTP キャッシュも書き直す。
 *  - それ以外（音声・フォント・アイコン・index.html など）: 'no-store'。HTTP キャッシュに書かない
 *    （Cache Storage にだけ置く）。
 */
function fetchCacheMode(path: string): 'reload' | 'no-store' {
  return path.startsWith('assets/') ? 'reload' : 'no-store';
}

async function fetchToCache(cache: Cache, path: string): Promise<void> {
  const url = scopeUrl(path);
  let lastError: unknown = null;
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(new Request(url, { cache: fetchCacheMode(path) }));
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${path}`);
      await cache.put(url, response);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`取得に失敗: ${path}`);
}

/** __MNW_HASHES__ が一覧と合う形（長さが件数×16 の小文字16進）のときだけ値を返す。ほかは空 */
function readHashes(): string {
  const value = typeof __MNW_HASHES__ === 'string' ? __MNW_HASHES__ : '';
  return value.length === FILES.length * HASH_LENGTH && /^[0-9a-f]*$/.test(value) ? value : '';
}

function canReuse(hashes: string): boolean {
  return (
    REUSE_ENABLED &&
    hashes !== '' &&
    typeof crypto !== 'undefined' &&
    typeof crypto.subtle !== 'undefined'
  );
}

async function sha256Head(body: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', body));
  let out = '';
  for (let i = 0; i < HASH_LENGTH / 2; i++) out += (digest[i] ?? 0).toString(16).padStart(2, '0');
  return out;
}

/** 写し元の候補: 自分以外の完成したコアのキャッシュ名（完成の新しい順）。読めないときは空 */
async function listReuseSources(): Promise<string[]> {
  try {
    const found: { name: string; at: number }[] = [];
    for (const name of await caches.keys()) {
      if (!isCoreCacheName(name) || name === CACHE_NAME) continue;
      const meta = await readMeta(name);
      if (meta && !meta.pending) found.push({ name, at: meta.installedAt });
    }
    return found.sort((a, b) => b.at - a.at).map((f) => f.name);
  } catch {
    return [];
  }
}

/**
 * 写し元から、sha256 の先頭 16 桁が want と同じファイルを探して cache に入れる。入れたら真。
 * 応答は照合したものをそのまま入れる（本文の確認は clone の読み出しで行い、確認してから入れる）。
 * ignoreSearch は付けない。例外・200 以外・不一致は次の写し元へ進み、全部外れたら偽（呼び手が配信から取る）。
 */
async function reuseOne(
  cache: Cache,
  path: string,
  want: string,
  sources: readonly string[],
): Promise<boolean> {
  const url = scopeUrl(path);
  for (const cacheName of sources) {
    try {
      // caches.match + cacheName は、消えたキャッシュを空で作り直さない
      const hit = await caches.match(url, { cacheName, ignoreVary: true });
      if (!hit || hit.status !== 200) continue;
      if ((await sha256Head(await hit.clone().arrayBuffer())) !== want) continue;
      await cache.put(url, hit);
      return true;
    } catch {
      // 次の写し元へ
    }
  }
  return false;
}

function writeMeta(cache: Cache, meta: CacheMeta): Promise<void> {
  return cache.put(
    scopeUrl(META_PATH),
    new Response(JSON.stringify(meta), { headers: { 'Content-Type': 'application/json' } }),
  );
}

async function precacheAll(): Promise<void> {
  const startedAt = Date.now();
  await caches.delete(CACHE_NAME);
  const cache = await caches.open(CACHE_NAME);
  const total = FILES.length;
  // 作りかけの印を先に書く。別の版の activate が「記録のないキャッシュ」として消さないようにする
  await writeMeta(cache, {
    version: VERSION,
    installedAt: Date.now(),
    fileCount: total,
    pending: true,
  });
  // 写し元は、自分の作りかけの印を書いたあとで求める。写せないとき（hash が無いなど）は caches.keys も呼ばない
  const hashes = readHashes();
  const sources = canReuse(hashes) ? await listReuseSources() : [];
  let done = 0;
  let next = 0;
  let reused = 0;
  let fetched = 0;
  let failure: unknown = null;
  let lastPost = 0;

  await broadcast({ type: 'precache-progress', done: 0, total });

  const worker = async (): Promise<void> => {
    while (failure === null) {
      const index = next++;
      const path = FILES[index];
      if (path === undefined) return;
      try {
        const want = hashes.slice(index * HASH_LENGTH, (index + 1) * HASH_LENGTH);
        if (
          sources.length > 0 &&
          path.startsWith(REUSE_PREFIX) &&
          (await reuseOne(cache, path, want, sources))
        ) {
          reused++;
        } else {
          await fetchToCache(cache, path);
          fetched++;
        }
      } catch (error) {
        failure = error ?? new Error('unknown');
        return;
      }
      done++;
      const now = Date.now();
      if (now - lastPost >= PROGRESS_INTERVAL_MS) {
        lastPost = now;
        void broadcast({ type: 'precache-progress', done, total });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, worker));
  if (failure !== null) throw failure;

  await writeMeta(cache, {
    version: VERSION,
    installedAt: Date.now(),
    fileCount: total,
    reused,
    fetched,
    ms: Date.now() - startedAt,
  });
  await broadcast({ type: 'precache-progress', done: total, total });
}

async function readMeta(cacheName: string): Promise<CacheMeta | null> {
  try {
    const response = await caches.match(scopeUrl(META_PATH), { cacheName });
    if (!response) return null;
    const meta = (await response.json()) as Partial<CacheMeta>;
    if (typeof meta.version !== 'string' || typeof meta.installedAt !== 'number') return null;
    return {
      version: meta.version,
      installedAt: meta.installedAt,
      fileCount: Number(meta.fileCount ?? 0),
      pending: meta.pending === true,
    };
  } catch {
    return null;
  }
}

/** 「直前の版」= 自分より前に完成した版のうち、最も新しいもの */
async function findPreviousName(): Promise<string | null> {
  const mine = await readMeta(CACHE_NAME);
  if (!mine) return null;
  const names = (await caches.keys()).filter((n) => isCoreCacheName(n) && n !== CACHE_NAME);
  let best: { name: string; at: number } | null = null;
  for (const name of names) {
    const meta = await readMeta(name);
    if (
      meta &&
      !meta.pending &&
      meta.installedAt < mine.installedAt &&
      (best === null || meta.installedAt > best.at)
    ) {
      best = { name, at: meta.installedAt };
    }
  }
  return best ? best.name : null;
}

let previousNamePromise: Promise<string | null> | null = null;
function getPreviousName(): Promise<string | null> {
  previousNamePromise ??= findPreviousName().catch(() => null);
  return previousNamePromise;
}

/**
 * 現在の版と直前の版を残し、それ以外を消す。ただし次は消さない:
 *  - install 中（pending）で、開始から PENDING_GRACE_MS 以内のキャッシュ（別の版が作っている最中）
 *  - 自分より新しい版の、完成したキャッシュ（待機中の新版）
 * 消すのは、古い版、期限切れの作りかけ、完成記録のないキャッシュ。
 * 教材パックのキャッシュ（mnw-pack/…）は対象外（ページが packs.json と packsMeta で整理する）。
 */
async function cleanupCaches(): Promise<void> {
  const mine = await readMeta(CACHE_NAME);
  const previous = await findPreviousName();
  const now = Date.now();
  const names = (await caches.keys()).filter(isCoreCacheName);
  await Promise.all(
    names
      .filter((n) => n !== CACHE_NAME && n !== previous)
      .map(async (n) => {
        const meta = await readMeta(n);
        if (meta?.pending && now - meta.installedAt < PENDING_GRACE_MS) return;
        if (meta && !meta.pending && mine && meta.installedAt > mine.installedAt) return;
        await caches.delete(n);
      }),
  );
  previousNamePromise = Promise.resolve(previous);
}

const MATCH_OPTIONS = { ignoreSearch: true, ignoreVary: true } as const;
const MATCH_OPTIONS_NO_SEARCH = { ignoreVary: true } as const;
type MatchOptions = typeof MATCH_OPTIONS | typeof MATCH_OPTIONS_NO_SEARCH;

/**
 * 照合の設定。クエリ文字列（?…）が無い URL は ignoreSearch を付けない
 * （付けると、準備済みのキャッシュで測って 1 回 20ms 前後かかり、付けないと 0.2ms 未満）。
 * 見つからないときに ignoreSearch 付きで照合し直すことはしない。
 * 判定は #fragment を除いた URL に「?」があるかで行う。#fragment 内の「?」では付けず、
 * 「?」だけの URL（a.js?）には付ける（Cache API は空のクエリを「無し」と同じには見ず、付けないと a.js に当たらない）。
 */
function matchOptions(url: string): MatchOptions {
  return (url.split('#')[0] ?? url).includes('?') ? MATCH_OPTIONS : MATCH_OPTIONS_NO_SEARCH;
}

/** コアの packs.json から「パス → そのファイルを含むパックのキャッシュ名（コアに合う版）」を作る */
let packOwnersPromise: Promise<Map<string, string[]>> | null = null;
async function loadPackOwners(): Promise<Map<string, string[]>> {
  const owners = new Map<string, string[]>();
  try {
    const res = await caches.match(scopeUrl(PACKS_INDEX_PATH), { cacheName: CACHE_NAME });
    if (!res) return owners;
    const index = (await res.json()) as Record<string, { files?: unknown; hash?: unknown }>;
    for (const [packId, entry] of Object.entries(index)) {
      if (typeof entry.hash !== 'string' || !Array.isArray(entry.files)) continue;
      for (const file of entry.files) {
        if (typeof file !== 'string') continue;
        const list = owners.get(file) ?? [];
        list.push(`${PACK_CACHE_PREFIX}${packId}@${entry.hash}`);
        owners.set(file, list);
      }
    }
  } catch {
    // packs.json が無い・読めない: パックの持ち主は分からない（下の「他の版」の探索だけ）
  }
  return owners;
}
function getPackOwners(): Promise<Map<string, string[]>> {
  packOwnersPromise ??= loadPackOwners();
  return packOwnersPromise;
}

/** scope からの相対パス（packs.json の files と同じ形）。scope の外なら null */
function relativePath(url: string): string | null {
  const scope = sw.registration.scope;
  if (!url.startsWith(scope)) return null;
  const rel = url.slice(scope.length).split(/[?#]/)[0] ?? '';
  try {
    return decodeURIComponent(rel);
  } catch {
    return rel;
  }
}

async function lookupPack(url: string, options: MatchOptions): Promise<Response | undefined> {
  const tried = new Set<string>();
  const rel = relativePath(url);
  if (rel !== null) {
    for (const cacheName of (await getPackOwners()).get(rel) ?? []) {
      tried.add(cacheName);
      const hit = await caches.match(url, { ...options, cacheName });
      if (hit) return hit;
    }
  }
  // 他の版のパック（旧タブが自分の版のパックを読む場合）
  for (const cacheName of await caches.keys()) {
    if (!cacheName.startsWith(PACK_CACHE_PREFIX) || tried.has(cacheName)) continue;
    const hit = await caches.match(url, { ...options, cacheName });
    if (hit) return hit;
  }
  return undefined;
}

async function lookup(url: string): Promise<Response | undefined> {
  try {
    // caches.match + cacheName は、消えたキャッシュを空で作り直さない
    const options = matchOptions(url);
    const current = await caches.match(url, { ...options, cacheName: CACHE_NAME });
    if (current) return current;
    const previous = await getPreviousName();
    if (previous) {
      const hit = await caches.match(url, { ...options, cacheName: previous });
      if (hit) return hit;
    }
    return await lookupPack(url, options);
  } catch {
    // キャッシュが読めないときはネットワークへ
  }
  return undefined;
}

/** 音声などの Range 要求に、キャッシュした全体から 206 で答える */
async function applyRange(request: Request, response: Response): Promise<Response> {
  const header = request.headers.get('range');
  if (!header || response.status !== 200) return response;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return response;
  const body = await response.arrayBuffer();
  const size = body.byteLength;
  let start: number;
  let end: number;
  if (m[1] === '') {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!(start <= end) || start >= size) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  }
  const headers = new Headers(response.headers);
  headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  headers.set('Content-Length', String(end - start + 1));
  headers.set('Accept-Ranges', 'bytes');
  return new Response(body.slice(start, end + 1), { status: 206, headers });
}

/**
 * index.html を返してよいナビゲーションか（ファイルを直接開く操作や /__manabi/ は除く）。
 * 前提: 拡張子の無い実ファイルは置かない（置くと、画面の経路とみなして index.html を返す）。
 */
function isAppRoute(url: URL): boolean {
  const scopePath = new URL(sw.registration.scope).pathname;
  const rel = url.pathname.startsWith(scopePath)
    ? url.pathname.slice(scopePath.length)
    : url.pathname;
  return rel === '' || rel === 'index.html' || (!rel.includes('.') && !rel.startsWith('__'));
}

async function respond(request: Request, url: URL): Promise<Response> {
  // 画面への移動は、根の URL などがキャッシュに無く、コア・直前の版・パックを全部探して外れるため、先に index.html を探す。
  // どのキャッシュにも index.html が無いときは、下の lookup(url) を経て fetch に進む
  const isNavigation = request.mode === 'navigate' && isAppRoute(url);
  if (isNavigation) {
    const index = await lookup(scopeUrl('index.html'));
    if (index) return index;
  }
  const cached = await lookup(url.href);
  if (cached) return applyRange(request, cached);
  return fetch(request);
}

sw.addEventListener('install', (event) => {
  event.waitUntil(
    precacheAll().catch(async (error: unknown) => {
      // 中途半端な版を残さない（install 失敗にする）
      await caches.delete(CACHE_NAME);
      throw error;
    }),
  );
});

sw.addEventListener('activate', (event) => {
  // 開いている画面を途中で新版に切り替えないため、clients の claim は呼ばない
  event.waitUntil(cleanupCaches());
});

sw.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== sw.location.origin) return;
  if (!url.href.startsWith(sw.registration.scope)) return;
  // 更新の窓口（/__manabi/…）の応答はキャッシュから返さない（状態は毎回、配信から読む）
  if (url.href.slice(sw.registration.scope.length).startsWith(MANABI_API_PREFIX)) return;
  // 教材パックの取得（ページの Cache API へ入れる）は、キャッシュを通さず配信元から取る
  if (request.headers.get(PACK_DOWNLOAD_HEADER) === '1') return;
  event.respondWith(respond(request, url));
});

function isClientMessage(data: unknown): data is ClientToSwMessage {
  if (typeof data !== 'object' || data === null) return false;
  const type = (data as { type?: unknown }).type;
  return type === 'SKIP_WAITING' || type === 'GET_VERSION';
}

sw.addEventListener('message', (event) => {
  const data = event.data;
  if (!isClientMessage(data)) return;
  if (data.type === 'SKIP_WAITING') {
    event.waitUntil(sw.skipWaiting());
    return;
  }
  const reply: VersionReplyMessage = { type: 'version', version: VERSION };
  const port = event.ports[0];
  if (port) port.postMessage(reply);
  else event.source?.postMessage(reply);
});
