import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PackDownloadFailure, PackProgress, PackStatus } from './packs';

/** usePackSetup（起動画面の初回準備の2段目）の流れ。packs.ts と本体の準備は差し替える（架空のパック） */
const m = vi.hoisted(() => ({
  statuses: [] as PackStatus[],
  failures: [] as { packId: string; reason: PackDownloadFailure }[],
  downloaded: [] as string[][],
  /** 取得中の進み具合・取得を終えたパック・番号・購読（packs.ts の代わり） */
  progress: new Map<string, PackProgress>(),
  finished: new Set<string>(),
  seq: 0,
  statusSeq: 0,
  listeners: new Set<() => void>(),
  /** 次の状態の読み込みだけ、この Promise の解決まで待たせる */
  hold: null as Promise<PackStatus[]> | null,
  /** true なら取得が終わらない（取得中のまま） */
  hangDownload: false,
}));

vi.mock('./index', () => ({
  useOfflineState: () => ({ status: 'ready', progress: null }),
}));

vi.mock('./packs', () => ({
  computePackStatuses: vi.fn(() => {
    const held = m.hold;
    m.hold = null;
    return held ?? Promise.resolve(m.statuses);
  }),
  downloadPackList: vi.fn((ids: string[]) => {
    m.downloaded.push([...ids]);
    return m.hangDownload ? new Promise<never>(() => undefined) : Promise.resolve(m.failures);
  }),
  getPackProgress: (id: string) => m.progress.get(id) ?? null,
  isPackFinished: (id: string) => m.finished.has(id),
  getPacksSeq: () => m.seq,
  getPacksStatusSeq: () => m.statusSeq,
  subscribePacks: (cb: () => void) => {
    m.listeners.add(cb);
    return () => {
      m.listeners.delete(cb);
    };
  },
}));

const { setupView, usePackSetup } = await import('./setup');
const packs = await import('./packs');

/** packs.ts の emit の代わり。進み具合だけなら statusChanged を false にする */
const notify = (statusChanged: boolean): void => {
  act(() => {
    m.seq++;
    if (statusChanged) m.statusSeq++;
    for (const cb of [...m.listeners]) cb();
  });
};

const prog = (packId: string, doneBytes: number): PackProgress => ({
  packId,
  doneFiles: 0,
  totalFiles: 1,
  doneBytes,
  totalBytes: 100,
});

const st = (packId: string, state: PackStatus['state']): PackStatus => ({
  packId,
  state,
  bytes: 100,
  fileCount: 1,
  hash: state === 'unavailable' ? null : `h-${packId}`,
  downloaded: null,
});

const setOnLine = (v: boolean): void => {
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => v });
};

beforeEach(() => {
  m.statuses = [];
  m.failures = [];
  m.downloaded = [];
  m.progress.clear();
  m.finished.clear();
  m.seq = 0;
  m.statusSeq = 0;
  m.hold = null;
  m.hangDownload = false;
  setOnLine(true);
});

afterEach(() => {
  cleanup();
  setOnLine(true);
});

describe('usePackSetup', () => {
  it('未取得と版の古いパックだけを取得する（そろったものは取らない）', async () => {
    m.statuses = [st('g3-math', 'not-downloaded'), st('g3-ja', 'outdated'), st('en-g34', 'ready')];
    const { result } = renderHook(() => usePackSetup(['en-g34', 'g3-ja', 'g3-math']));
    await waitFor(() => expect(m.downloaded).toEqual([['g3-ja', 'g3-math']]));
    await waitFor(() => expect(result.current.checking).toBe(false));
    expect(result.current.outdated).toEqual(['g3-ja']);
    expect(setupView(result.current)).toEqual({ kind: 'preparing', percent: 0, renewing: true });
  });

  it('オフラインで失敗したら止まり、つながったら（online）自動で取り直す', async () => {
    m.statuses = [st('g3-math', 'not-downloaded')];
    m.failures = [{ packId: 'g3-math', reason: 'offline' }];
    const { result } = renderHook(() => usePackSetup(['g3-math']));
    await waitFor(() =>
      expect(setupView(result.current)).toEqual({ kind: 'failed', offline: true }),
    );
    expect(m.downloaded).toHaveLength(1);

    m.failures = [];
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(m.downloaded).toHaveLength(2));
    await waitFor(() => expect(setupView(result.current).kind).toBe('preparing'));
  });

  it('つながっていないため一覧（packs.json）を読めないときもオフラインの案内にし、つながったら読み直す', async () => {
    setOnLine(false);
    m.statuses = [st('g3-math', 'unavailable')];
    const { result } = renderHook(() => usePackSetup(['g3-math']));
    await waitFor(() =>
      expect(setupView(result.current)).toEqual({ kind: 'failed', offline: true }),
    );
    expect(m.downloaded).toHaveLength(0);

    m.statuses = [st('g3-math', 'not-downloaded')];
    act(() => {
      setOnLine(true);
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(m.downloaded).toEqual([['g3-math']]));
  });

  it('つながっていて一覧を読めないときは、おうちの ひとへの案内（自動では取り直さない）', async () => {
    m.statuses = [st('g3-math', 'unavailable')];
    const { result } = renderHook(() => usePackSetup(['g3-math']));
    await waitFor(() =>
      expect(setupView(result.current)).toEqual({ kind: 'failed', offline: false }),
    );
    expect(result.current.failures).toEqual([{ packId: 'g3-math', reason: 'unavailable' }]);
  });

  it('retry で失敗を消して取り直す', async () => {
    m.statuses = [st('g3-math', 'not-downloaded')];
    m.failures = [{ packId: 'g3-math', reason: 'quota' }];
    const { result } = renderHook(() => usePackSetup(['g3-math']));
    await waitFor(() => expect(setupView(result.current).kind).toBe('failed'));
    m.failures = [];
    act(() => result.current.retry());
    await waitFor(() => expect(m.downloaded).toHaveLength(2));
    await waitFor(() => expect(setupView(result.current).kind).toBe('preparing'));
  });

  it('進み具合の知らせが 150ms ごとに続いても、状態が変わったら待たずに読み直す', async () => {
    m.statuses = [st('g3-math', 'not-downloaded')];
    m.hangDownload = true;
    renderHook(() => usePackSetup(['g3-math']));
    await waitFor(() => expect(m.downloaded).toHaveLength(1));
    const timer = setInterval(() => notify(false), 100); // 進み具合の知らせ（150ms より短い間隔）
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const before = vi.mocked(packs.computePackStatuses).mock.calls.length;
      notify(true); // パックの始まり・終わりなど、状態が変わりうるとき
      await waitFor(() =>
        expect(vi.mocked(packs.computePackStatuses).mock.calls.length).toBeGreaterThan(before),
      );
      // 進み具合だけの知らせでは読み直さない
      const after = vi.mocked(packs.computePackStatuses).mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(vi.mocked(packs.computePackStatuses).mock.calls.length).toBe(after);
    } finally {
      clearInterval(timer);
    }
  });

  it('パックが終わった直後は、状態を読み直すまでの間も割合が下がらない', async () => {
    m.statuses = [st('g3-math', 'not-downloaded'), st('g3-ja', 'not-downloaded')];
    m.hangDownload = true;
    m.progress.set('g3-math', prog('g3-math', 100));
    const { result } = renderHook(() => usePackSetup(['g3-math', 'g3-ja']));
    await waitFor(() => expect(result.current.checking).toBe(false));
    expect(setupView(result.current)).toMatchObject({ kind: 'preparing', percent: 50 });

    // g3-math が終わった。状態の読み直しは、まだ古い答え（未取得）を返す途中
    let release: (s: PackStatus[]) => void = () => undefined;
    m.hold = new Promise<PackStatus[]>((resolve) => {
      release = resolve;
    });
    const calls = vi.mocked(packs.computePackStatuses).mock.calls.length;
    m.progress.delete('g3-math');
    m.finished.add('g3-math');
    notify(true);
    await waitFor(() =>
      expect(vi.mocked(packs.computePackStatuses).mock.calls.length).toBeGreaterThan(calls),
    );
    expect(setupView(result.current)).toMatchObject({ kind: 'preparing', percent: 50 });

    // 読み直しが済んだあとも同じ
    release([st('g3-math', 'ready'), st('g3-ja', 'not-downloaded')]);
    await waitFor(() => expect(result.current.missing).toEqual(['g3-ja']));
    expect(setupView(result.current)).toMatchObject({ kind: 'preparing', percent: 50 });
  });

  it('既定パックが無い（幼児だけ）ときは何も取得せず、すぐ準備完了', async () => {
    const { result } = renderHook(() => usePackSetup([]));
    expect(result.current.stage).toBe('ready');
    await Promise.resolve();
    expect(m.downloaded).toHaveLength(0);
  });
});
