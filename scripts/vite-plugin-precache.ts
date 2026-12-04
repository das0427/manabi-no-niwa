import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformWithOxc } from 'vite';
import type { Plugin, ResolvedConfig } from 'vite';

/**
 * プリキャッシュと Service Worker の生成（docs/architecture.md 7章、docs/expansion/architecture.md 6章）。
 *
 * ビルド後に dist/ のファイル（sw.js 自身・.map・version.json・隠しファイルを除く）を
 * 「コア」と「小学生の教材パック」に分け、
 *  - dist/packs.json: { [packId]: { files, bytes, hash } }（パックごとの取得単位。コアに含める）
 *  - dist/sw.js: src/sw/sw.ts を変換し、先頭にコアの版IDとコアのファイル一覧を埋め込んだもの
 *    （一覧の次の行に、各ファイルの内容の sha256 の先頭 16 桁を並べた __MNW_HASHES__ も埋め込む。
 *    SW が audio/ を前の版から写すかどうかの照合に使う。__MNW_HASHES__ を足しても、版IDの入力は増えない。
 *    どちらも entries の sha256 から決まる）
 *  - dist/version.json: { version（SW の版ID）, fileCount, totalBytes, appVersion（package.json の版。ビルドのときだけ） }
 * を出力する。版ID はコアのファイル（packs.json を含む）だけから作り、パックのファイルの内容は含めない。
 * あわせて本番ビルドの index.html に CSP を入れる。
 *
 * パックの分け方（R#5）:
 *  - Vite の manifest（dist/.vite/manifest.json）の import のつながりから、各パックの入口
 *    `src/packs/<packId>/index.ts` から辿れて、コアの入口（index.html）から辿れないファイルをパックに入れる。
 *  - `public/audio/<packId>/**`（dist の audio/<packId>/）はそのパックに入れる。
 *  - 幼児のパック（CORE_PACK_IDS）はコアに同梱する（R#20）。
 *  - 共有データ（src/packs/_data/**）は 1 ファイル 1 チャンク（assets/packs/_data/…）。コアから辿れればコア、
 *    そうでなければ、それを使うすべてのパックの files に入る（各パックのキャッシュに重複して入る）。
 */

// ---------------------------------------------------------------- 教材パック（定数と分割の規則）

/** 教材パックのソースの置き場所（src からの相対） */
export const PACKS_DIR = 'src/packs';
/** パックの一覧（dist からの相対）。コアに含める */
export const PACKS_FILE = 'packs.json';
/** Vite の build manifest（dist からの相対。build.manifest: true） */
export const MANIFEST_FILE = '.vite/manifest.json';
/** コアに同梱するパック（幼児: R#20）と、コア扱いの見本パック */
export const CORE_PACK_IDS: readonly string[] = ['p23', 'p4', 'p5', 'en-pre', '_sample-core'];
/** 共有データのディレクトリ名（src/packs/_data） */
export const SHARED_DATA_DIR = '_data';
/** 見本パック（VITE_MNW_SAMPLE_PACKS=1 のときだけビルドに入る）の接頭辞 */
export const SAMPLE_PACK_PREFIX = '_sample-';
/** packId の形式。英小文字・数字・ハイフン（'@' と '/' を含まない）。先頭の '_' は見本パックだけ */
export const PACK_ID_RE = /^_?[a-z0-9][a-z0-9-]*$/;

export function isCorePack(packId: string): boolean {
  return CORE_PACK_IDS.includes(packId);
}

function toPosix(p: string): string {
  return p.replaceAll('\\', '/');
}

/** モジュール ID がパックの入口（src/packs/<packId>/index.ts）なら packId を返す（共有データは除く） */
export function packEntryId(moduleId: string | null | undefined): string | null {
  if (!moduleId || moduleId.startsWith('\0')) return null;
  const id = toPosix(moduleId.split('?')[0] ?? moduleId);
  const m = /\/src\/packs\/([^/]+)\/index\.ts$/.exec(id);
  if (!m || m[1] === SHARED_DATA_DIR) return null;
  return m[1]!;
}

/**
 * codeSplitting（旧 manualChunks）の名前の関数。モジュール ID から、パックのチャンク名を返す（対象外は null）。
 *  - src/packs/<packId>/index.ts      → null（入口は自分だけの動的 import のチャンクにする。下記）
 *  - src/packs/<packId>/** の残り     → packs/<packId>/<packId>   （出力: assets/packs/<packId>/<packId>.js）
 *  - src/packs/_data/<path>.<ext>     → packs/_data/<path>         （1 ファイル 1 チャンク）
 *  - src/packs/loader.ts など直下のファイル → null（コア）
 *
 * 入口をグループに入れない理由: グループのチャンクに入った動的 import 先は、rolldown が名前空間
 * オブジェクトを作って返す。その補助関数（__export）が本体の hash 付きチャンクに置かれ、パックが
 * それを import するため、本体を更新するとパックの内容（packs.json の hash）も変わっていた。
 * 入口だけを独立したチャンク（packChunkFileName: assets/packs/<packId>/index.js）にすると、
 * そのチャンクは `export { x as default }` をそのまま持ち、名前空間も補助関数も要らない。
 */
export function packChunkName(moduleId: string): string | null {
  if (moduleId.startsWith('\0')) return null;
  if (packEntryId(moduleId)) return null;
  const id = toPosix(moduleId.split('?')[0] ?? moduleId);
  const m = /\/src\/packs\/([^/]+)\/(.+)$/.exec(id);
  if (!m) return null;
  const dir = m[1]!;
  const rest = m[2]!;
  if (dir === SHARED_DATA_DIR) return `packs/${SHARED_DATA_DIR}/${rest.replace(/\.[^./]+$/, '')}`;
  return `packs/${dir}/${dir}`;
}

/**
 * chunkFileNames の関数。パックの入口・パックのグループ・pack-runtime は hash を付けない固定名
 * （版は packs.json の内容 hash で管理する）。それ以外は本体として hash 付き。
 */
export function packChunkFileName(chunk: { name: string; facadeModuleId: string | null }): string {
  const entry = packEntryId(chunk.facadeModuleId);
  if (entry) return `assets/packs/${entry}/index.js`;
  if (chunk.name === 'pack-runtime' || chunk.name.startsWith('packs/')) return 'assets/[name].js';
  return 'assets/[name]-[hash].js';
}

export interface ManifestChunk {
  file: string;
  src?: string;
  name?: string;
  isEntry?: boolean;
  isDynamicEntry?: boolean;
  imports?: string[];
  dynamicImports?: string[];
  css?: string[];
  assets?: string[];
}
export type ViteManifest = Record<string, ManifestChunk>;

export interface PackIndexEntry {
  /** dist からの相対パス（パス順） */
  files: string[];
  bytes: number;
  /** パックの内容のハッシュ（16桁の16進）。packHash() */
  hash: string;
}
export type PackIndex = Record<string, PackIndexEntry>;

/**
 * 出力ファイルがパック自身のチャンクなら packId を返す（assets/packs/<packId>/…。共有データは除く）。
 * パックの入口（assets/packs/<packId>/index.js）の manifest のキーはソースのパスだが、グループの
 * チャンクのキーはチャンク名（例 `_g1-math.js`）になる。そのため出力ファイルの場所で判定する。
 */
export function packIdOfFile(file: string): string | null {
  const m = /^assets\/packs\/([^/]+)\//.exec(toPosix(file));
  if (!m || m[1] === SHARED_DATA_DIR) return null;
  return m[1]!;
}

/** 共有データのチャンクか（assets/packs/_data/…） */
export function isSharedDataFile(file: string): boolean {
  return toPosix(file).startsWith(`assets/packs/${SHARED_DATA_DIR}/`);
}

/** manifest の、パックごとのチャンクのキー（コア同梱を含む） */
export function packChunkKeys(manifest: ViteManifest): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [key, chunk] of Object.entries(manifest)) {
    const id = packIdOfFile(chunk.file);
    if (!id || !chunk.file.endsWith('.js')) continue;
    out.set(id, [...(out.get(id) ?? []), key]);
  }
  return out;
}

function chunkFiles(c: ManifestChunk): string[] {
  return [c.file, ...(c.css ?? []), ...(c.assets ?? [])];
}

/** start から imports / dynamicImports を辿る（stop が true のキーには入らない） */
export function manifestClosure(
  manifest: ViteManifest,
  start: readonly string[],
  stop: (key: string) => boolean = () => false,
): { keys: Set<string>; files: Set<string> } {
  const keys = new Set<string>();
  const files = new Set<string>();
  const queue = [...start];
  while (queue.length > 0) {
    const key = queue.pop()!;
    if (keys.has(key)) continue;
    const chunk = manifest[key];
    if (!chunk) continue;
    keys.add(key);
    for (const f of chunkFiles(chunk)) files.add(f);
    for (const next of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) {
      if (!keys.has(next) && !stop(next)) queue.push(next);
    }
  }
  return { keys, files };
}

export interface PackPartition {
  /** 分離するパック（小学生）の packId → ファイル（dist からの相対） */
  packs: Map<string, Set<string>>;
  /** コアの入口から辿れるファイル（分離するパックのチャンクには入らない） */
  coreReach: Set<string>;
  /** manifest にあるパックのチャンクのキー（コア同梱を含む） */
  chunks: Map<string, string[]>;
}

/**
 * manifest と dist のファイル一覧から、分離するパックのファイルを決める。
 * コアの入口から辿れるものはコア。パックのチャンクから辿れて、コアから辿れないものはそのパック
 * （共有データは、それを使うすべてのパック）。audio/<packId>/** はそのパック。
 */
export function partitionPacks(
  manifest: ViteManifest,
  distPaths: readonly string[],
): PackPartition {
  const chunks = packChunkKeys(manifest);
  const separateKeys = new Set(
    [...chunks].filter(([id]) => !isCorePack(id)).flatMap(([, keys]) => keys),
  );
  const coreStart = Object.keys(manifest).filter((k) => manifest[k]?.isEntry);
  const coreReach = manifestClosure(manifest, coreStart, (k) => separateKeys.has(k)).files;

  const packs = new Map<string, Set<string>>();
  for (const [id, keys] of chunks) {
    if (isCorePack(id)) continue;
    const own = new Set(keys);
    const reach = manifestClosure(manifest, keys, (k) => !own.has(k) && separateKeys.has(k));
    const files = new Set([...reach.files].filter((f) => !coreReach.has(f)));
    for (const p of distPaths) if (p.startsWith(`audio/${id}/`)) files.add(p);
    packs.set(id, files);
  }
  return { packs, coreReach, chunks };
}

/** パックのハッシュ: パス順の「パス \0 内容の sha256」の並びの sha256（16桁）。画面側の検証と同じ計算 */
export function packHash(files: readonly { path: string; hash: string }[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const text = sorted.map((f) => `${f.path}\0${f.hash}\n`).join('');
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** パックごとの files / bytes / hash を作る */
export function buildPackIndex(
  partition: PackPartition,
  entries: readonly PrecacheEntry[],
): PackIndex {
  const byPath = new Map(entries.map((e) => [e.path, e]));
  const index: PackIndex = {};
  for (const id of [...partition.packs.keys()].sort()) {
    const list = [...(partition.packs.get(id) ?? [])]
      .map((p) => byPath.get(p))
      .filter((e): e is PrecacheEntry => e !== undefined)
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    index[id] = {
      files: list.map((e) => e.path),
      bytes: list.reduce((s, e) => s + e.size, 0),
      hash: packHash(list),
    };
  }
  return index;
}

export interface PrecacheEntry {
  /** dist からの相対パス（"/" 区切り） */
  path: string;
  size: number;
  /** 内容の sha256（16進） */
  hash: string;
}

export interface VersionInfo {
  /** Service Worker の版ID（プリキャッシュの内容のハッシュ）。アプリの版の番号ではない */
  version: string;
  fileCount: number;
  totalBytes: number;
  /**
   * アプリの版の番号（package.json の version。例 "2.1.0"）。finalizeDist の options.appVersion を渡したときだけ出る。
   * リリースの作成（scripts/package-release.ts）と配信（serve.py）の自己検査が、dist と版の番号の食い違いを見つけるために使う。
   * 版IDの計算には入れない（version.json はプリキャッシュに入らない）。
   */
  appVersion?: string;
}

export const SW_FILE = 'sw.js';
export const VERSION_FILE = 'version.json';
const SW_SOURCE = fileURLToPath(new URL('../src/sw/sw.ts', import.meta.url));

/** プリキャッシュに含めない（sw.js 自身、ソースマップ、版情報、隠しファイル・隠しディレクトリ（.vite/ の manifest など）） */
export function isExcluded(relPath: string): boolean {
  return (
    relPath === SW_FILE ||
    relPath === VERSION_FILE ||
    relPath.endsWith('.map') ||
    relPath.split('/').some((seg) => seg.startsWith('.'))
  );
}

/**
 * リンク（ジャンクション・シンボリックリンク）の先をたどるときの設定。E2E の dist の写しだけが渡す。
 * 本番のビルドは渡さず、リンクはたどらない（無いものとして扱う）。
 */
export interface FollowLinks {
  /**
   * たどってよいリンクの先（dist の中に加えて許す場所）。E2E の写しがつないだ音声の実体のフォルダを渡す。
   * dist の中でも、ここにある場所の中でもない先を指すリンクは、エラーにする。
   */
  allow?: readonly string[];
}

/** target が root と同じ場所か、その中か（Windows では大文字小文字を区別しない） */
export function isInsideDir(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  const outside = rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
  return !outside;
}

interface FollowState {
  /** たどってよい場所（realpath）: dist 自身と、follow.allow */
  roots: readonly string[];
  /** いま歩いている道すじのフォルダ（realpath）。リンクがここへ戻ってきたらループ */
  chain: readonly string[];
}

/**
 * リンクの先を確かめる。dist の外（許した場所の外）を指していれば投げる。
 * 道すじの上のフォルダへ戻るループなら loop を true にして返す（呼び出し側が飛ばす）。
 */
async function resolveLink(
  linkPath: string,
  state: FollowState,
): Promise<{ real: string; loop: boolean }> {
  const real = await realpath(linkPath);
  if (!state.roots.some((r) => isInsideDir(r, real))) {
    throw new Error(`dist の外を指すリンクはたどれません: ${linkPath} -> ${real}`);
  }
  return { real, loop: state.chain.some((c) => path.relative(c, real) === '') };
}

async function walk(
  dir: string,
  rel: string,
  out: PrecacheEntry[],
  known?: ReadonlyMap<string, PrecacheEntry>,
  follow?: FollowState,
): Promise<void> {
  const items = await readdir(path.join(dir, rel), { withFileTypes: true });
  const here = follow
    ? { ...follow, chain: [...follow.chain, await realpath(path.join(dir, rel))] }
    : undefined;
  for (const item of items) {
    const relPath = rel === '' ? item.name : `${rel}/${item.name}`;
    // E2E の dist の写しは、音声のフォルダをジャンクション（リンク）でつなぐ。
    // follow を渡されたときだけ、リンクの先も dist の一部として数える（本番のビルドは渡さず、リンクは無いものとして扱う）
    let isDir = item.isDirectory();
    let isFile = item.isFile();
    if (item.isSymbolicLink() && here) {
      const { loop } = await resolveLink(path.join(dir, relPath), here);
      if (loop) continue;
      const target = await stat(path.join(dir, relPath));
      isDir = target.isDirectory();
      isFile = target.isFile();
    }
    if (isDir) {
      await walk(dir, relPath, out, known, here);
    } else if (isFile && !isExcluded(relPath)) {
      const knownEntry = known?.get(relPath);
      if (knownEntry) {
        out.push({ ...knownEntry, path: relPath });
        continue;
      }
      const buf = await readFile(path.join(dir, relPath));
      out.push({
        path: relPath,
        size: (await stat(path.join(dir, relPath))).size,
        hash: createHash('sha256').update(buf).digest('hex'),
      });
    }
  }
}

/**
 * dist のプリキャッシュ対象を、パス順で返す。
 * known にある相対パスのファイルは、読まずに（stat もせずに）その値を使う。
 * リンクは、followLinks を渡したときだけたどる（渡さなければ無いものとして扱う）。
 * たどるときは、同じ道すじへ戻るリンク（ループ）は飛ばし、dist の外（followLinks.allow の外）を指すリンクはエラーにする。
 */
export async function listDistFiles(
  distDir: string,
  known?: ReadonlyMap<string, PrecacheEntry>,
  followLinks?: FollowLinks,
): Promise<PrecacheEntry[]> {
  const out: PrecacheEntry[] = [];
  let follow: FollowState | undefined;
  if (followLinks) {
    const roots = [await realpath(distDir)];
    for (const a of followLinks.allow ?? []) roots.push(await realpath(a));
    follow = { roots, chain: [] };
  }
  await walk(distDir, '', out, known, follow);
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** 版ID: ファイル一覧（パスと内容ハッシュ）と SW ソースの変換結果から 12 桁の16進を作る */
export function computeVersion(entries: readonly PrecacheEntry[], swTemplate: string): string {
  const h = createHash('sha256');
  h.update(createHash('sha256').update(swTemplate).digest('hex'));
  for (const e of [...entries].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    h.update(`\n${e.path}\0${e.hash}`);
  }
  return h.digest('hex').slice(0, 12);
}

/**
 * 変換済みの SW 本体の先頭に、版IDと一覧を付ける。
 * hashes は files と同じ順の、各ファイルの内容の sha256 の先頭 16 桁。__MNW_FILES__ の次の行に、
 * 16 桁を件数ぶん並べた 1 つの文字列として出す（SW の使い回しの照合用）。
 * 件数が files と違う、または 16 桁の小文字16進でない値があるときは空の文字列にする（SW は使い回さず全件を取得する）。
 * __MNW_FILES__ の行の形は変えない（release-lib の parsePrecacheLists と check-packs が 1 行を前提にしている）。
 */
export function renderServiceWorker(
  swTemplate: string,
  version: string,
  files: readonly string[],
  hashes: readonly string[] = [],
): string {
  const valid = hashes.length === files.length && hashes.every((h) => /^[0-9a-f]{16}$/.test(h));
  return (
    `/* manabi-no-niwa service worker / version ${version} (generated) */\n` +
    `const __MNW_VERSION__ = ${JSON.stringify(version)};\n` +
    `const __MNW_FILES__ = ${JSON.stringify(files)};\n` +
    `const __MNW_HASHES__ = ${JSON.stringify(valid ? hashes.join('') : '')};\n` +
    swTemplate
  );
}

/** src/sw/sw.ts を、単独で動く 1 ファイルの JS にする */
export async function transpileServiceWorker(sourcePath: string = SW_SOURCE): Promise<string> {
  const source = await readFile(sourcePath, 'utf8');
  const result = await transformWithOxc(source, sourcePath, { lang: 'ts', target: 'es2022' });
  // 型の import だけでモジュール扱いにしているため、変換結果に空の `export {}` が残る。classic script では不要
  const code = result.code.replace(/^export\s*\{\s*\};?\s*$/gm, '');
  if (/^\s*(import|export)\b/m.test(code)) {
    throw new Error(
      'sw.ts は import / export を含められません（単独の 1 ファイルとして動かすため）',
    );
  }
  return code;
}

export interface FinalizeOptions {
  /** SW のソース（テスト用に差し替え可能） */
  swSourcePath?: string;
  /** アプリの版の番号。あれば version.json の appVersion に書く（無ければ欄を出さない） */
  appVersion?: string;
  /**
   * 内容が変わらないと分かっているファイル（E2E の写しがつないだ音声）の size と hash（キーは dist からの相対パス）。
   * ここにあるファイルは読み直さない。ビルドでは使わない。
   */
  knownEntries?: ReadonlyMap<string, PrecacheEntry>;
  /** リンクの先をたどる（E2E の写しがつないだ音声用）。渡さなければリンクはたどらない。ビルドでは渡さない */
  followLinks?: FollowLinks;
}

/** package.json の version（文字列）を読む。ビルドのとき dist/version.json の appVersion に入れる */
export async function readAppVersion(root: string): Promise<string> {
  const file = path.join(root, 'package.json');
  const pkg = JSON.parse(await readFile(file, 'utf8')) as { version?: unknown };
  if (typeof pkg.version !== 'string' || pkg.version === '') {
    throw new Error(`${file} に version（文字列）がありません`);
  }
  return pkg.version;
}

/** dist の manifest を読む（無ければ null。Vite 以外で作った dist やテスト用の dist） */
export async function readManifest(distDir: string): Promise<ViteManifest | null> {
  const file = path.join(distDir, MANIFEST_FILE);
  if (!existsSync(file)) return null;
  return JSON.parse(await readFile(file, 'utf8')) as ViteManifest;
}

/**
 * ビルドに入っていない見本パックの音声（dist/audio/_sample-*）を消す。
 * public/ は常に dist にコピーされるため、見本を入れないビルドでは本番の dist に残さない。
 */
async function removeUnbuiltSampleAudio(
  distDir: string,
  built: ReadonlySet<string>,
): Promise<void> {
  const audioDir = path.join(distDir, 'audio');
  if (!existsSync(audioDir)) return;
  for (const item of await readdir(audioDir, { withFileTypes: true })) {
    if (item.isDirectory() && item.name.startsWith(SAMPLE_PACK_PREFIX) && !built.has(item.name)) {
      await rm(path.join(audioDir, item.name), { recursive: true, force: true });
    }
  }
}

/**
 * dist/ を走査して dist/packs.json・dist/sw.js・dist/version.json を（再）生成する。
 * ビルド後のほか、テストで dist のコピーを加工したあとの再生成にも使う。
 * manifest（.vite/manifest.json）が無い dist では、パックの分離をせず packs.json も作らない（従来どおり）。
 */
export async function finalizeDist(
  distDir: string,
  options: FinalizeOptions = {},
): Promise<VersionInfo> {
  if (!existsSync(distDir)) throw new Error(`dist が見つかりません: ${distDir}`);
  const swTemplate = await transpileServiceWorker(options.swSourcePath);
  const manifest = await readManifest(distDir);
  let packFiles = new Set<string>();
  if (manifest) {
    const builtPacks = new Set(packChunkKeys(manifest).keys());
    await removeUnbuiltSampleAudio(distDir, builtPacks);
    await rm(path.join(distDir, PACKS_FILE), { force: true });
    const all = await listDistFiles(distDir, options.knownEntries, options.followLinks);
    const partition = partitionPacks(
      manifest,
      all.map((e) => e.path),
    );
    const index = buildPackIndex(partition, all);
    packFiles = new Set(Object.values(index).flatMap((p) => p.files));
    await writeFile(path.join(distDir, PACKS_FILE), `${JSON.stringify(index, null, 2)}\n`, 'utf8');
  }
  const entries = (await listDistFiles(distDir, options.knownEntries, options.followLinks)).filter(
    (e) => !packFiles.has(e.path),
  );
  if (entries.length === 0) throw new Error('プリキャッシュ対象のファイルがありません');
  const version = computeVersion(entries, swTemplate);
  const totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
  await writeFile(
    path.join(distDir, SW_FILE),
    renderServiceWorker(
      swTemplate,
      version,
      entries.map((e) => e.path),
      entries.map((e) => e.hash.slice(0, 16)),
    ),
    'utf8',
  );
  const info: VersionInfo = { version, fileCount: entries.length, totalBytes };
  if (options.appVersion !== undefined) info.appVersion = options.appVersion;
  await writeFile(path.join(distDir, VERSION_FILE), `${JSON.stringify(info, null, 2)}\n`, 'utf8');
  return info;
}

/** 本番ビルドの CSP（docs/architecture.md 11章）。style-src の unsafe-inline は React の style 属性のため */
export const CSP =
  "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; " +
  "media-src 'self' blob: data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; " +
  "font-src 'self'; object-src 'none'; base-uri 'self'";

function cspPlugin(): Plugin {
  return {
    name: 'mnw-csp',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler() {
        return [
          {
            tag: 'meta',
            attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP },
            injectTo: 'head-prepend',
          },
        ];
      },
    },
  };
}

function swPlugin(): Plugin {
  let config: ResolvedConfig | null = null;
  let written = false;
  return {
    name: 'mnw-precache',
    apply: 'build',
    configResolved(resolved) {
      config = resolved;
    },
    buildStart() {
      written = false;
    },
    writeBundle() {
      written = true;
    },
    closeBundle: {
      order: 'post',
      sequential: true,
      async handler() {
        if (!config || !written) return;
        const distDir = path.resolve(config.root, config.build.outDir);
        const info = await finalizeDist(distDir, { appVersion: await readAppVersion(config.root) });
        config.logger.info(
          `[mnw-precache] version ${info.version} (app ${info.appVersion}): ${info.fileCount} files, ${(info.totalBytes / 1024).toFixed(1)} KiB`,
        );
        const manifest = await readManifest(distDir);
        if (manifest) {
          const index = JSON.parse(
            await readFile(path.join(distDir, PACKS_FILE), 'utf8'),
          ) as PackIndex;
          for (const [id, p] of Object.entries(index)) {
            config.logger.info(
              `[mnw-precache] pack ${id}@${p.hash}: ${p.files.length} files, ${(p.bytes / 1024).toFixed(1)} KiB`,
            );
          }
        }
      },
    },
  };
}

export function precachePlugin(): Plugin[] {
  return [cspPlugin(), swPlugin()];
}
