import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PackStatus } from '../core/offline/packs';

const mocks = vi.hoisted(() => ({
  statuses: [] as PackStatus[],
  deletePack: vi.fn(async () => undefined),
  downloadPack: vi.fn(async () => undefined),
  redownloadOutdated: vi.fn(async () => []),
  listPackStatus: vi.fn(),
  /** 取得の状態（packs.ts の代わり）。notify で購読者に知らせる */
  net: {
    seq: 0,
    statusSeq: 0,
    progress: new Map<string, unknown>(),
    finished: new Set<string>(),
    listeners: new Set<() => void>(),
  },
}));

vi.mock('../core/offline/packs', () => ({
  subscribePacks: (cb: () => void) => {
    mocks.net.listeners.add(cb);
    return () => {
      mocks.net.listeners.delete(cb);
    };
  },
  getPacksSeq: () => mocks.net.seq,
  getPacksStatusSeq: () => mocks.net.statusSeq,
  getPackProgress: (id: string) => mocks.net.progress.get(id) ?? null,
  getPackError: () => null,
  isPackFinished: (id: string) => mocks.net.finished.has(id),
}));

function notify(statusChanged: boolean): void {
  mocks.net.seq++;
  if (statusChanged) mocks.net.statusSeq++;
  for (const cb of [...mocks.net.listeners]) cb();
}

vi.mock('../packs/loader', () => ({
  listPackStatus: async () => {
    mocks.listPackStatus();
    return mocks.statuses;
  },
  deletePack: mocks.deletePack,
  downloadPack: mocks.downloadPack,
  redownloadOutdated: mocks.redownloadOutdated,
}));

const { PacksTab, packLabel } = await import('./PacksTab');

const st = (packId: string, state: PackStatus['state']): PackStatus => ({
  packId,
  state,
  bytes: 2 * 1024 * 1024,
  fileCount: 3,
  hash: 'h',
  downloaded:
    state === 'ready' || state === 'outdated'
      ? { packId, hash: 'h0', bytes: 2 * 1024 * 1024, fileCount: 3, downloadedAt: 1 }
      : null,
});

beforeEach(() => {
  mocks.deletePack.mockClear();
  mocks.downloadPack.mockClear();
  mocks.redownloadOutdated.mockClear();
  mocks.listPackStatus.mockClear();
  mocks.net.progress.clear();
  mocks.net.finished.clear();
});
afterEach(cleanup);

async function renderTab(statuses: PackStatus[]): Promise<void> {
  mocks.statuses = statuses;
  await act(async () => {
    render(<PacksTab />);
  });
  await screen.findByTestId('packs-total');
}

describe('PacksTab（きょうざい）', () => {
  it('一覧・大きさ・状態。バージョンが古いものがあれば一括再取得の札', async () => {
    await renderTab([
      st('g1-math', 'ready'),
      st('g3-kokugo', 'outdated'),
      st('kanji-g12', 'not-downloaded'),
      st('p4', 'core'),
    ]);
    expect(screen.getByTestId('pack-row-g1-math').textContent).toContain('小1 算数');
    expect(screen.getByTestId('pack-row-g1-math').textContent).toContain('2.0 MB');
    expect(screen.getByTestId('pack-state-g1-math').textContent).toContain('取得済み');
    expect(screen.getByTestId('pack-state-g3-kokugo').textContent).toContain('バージョンが古い');
    expect(screen.getByTestId('pack-state-kanji-g12').textContent).toBe('未取得');
    expect(screen.getByTestId('packs-core').textContent).toContain('4歳');
    expect(screen.queryByTestId('pack-row-p4')).toBeNull();

    fireEvent.click(screen.getByTestId('packs-redownload-all'));
    expect(mocks.redownloadOutdated).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('pack-download-kanji-g12'));
    expect(mocks.downloadPack).toHaveBeenCalledWith('kanji-g12');
  });

  it('幼児の英語は見出しを分け、一覧を読めないときも小学生の表に入らない', async () => {
    await renderTab([st('en-pre', 'unavailable'), st('p4', 'unavailable'), st('en-g34', 'ready')]);
    expect(screen.getByTestId('packs-core-en').textContent).toContain('幼児の英語');
    expect(screen.queryByTestId('pack-row-en-pre')).toBeNull();
    expect(screen.queryByTestId('pack-row-p4')).toBeNull();
    expect(screen.getByTestId('pack-row-en-g34').textContent).toContain('英語（小3・小4）');
  });

  it('削除は確認のあとで、記録は消えないと説明する', async () => {
    await renderTab([st('g1-math', 'ready')]);
    expect(screen.queryByTestId('packs-outdated')).toBeNull();
    fireEvent.click(screen.getByTestId('pack-delete-g1-math'));
    expect(screen.getByTestId('confirm-dialog').textContent).toContain('学習の記録は消えません');
    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-ok'));
    });
    expect(mocks.deletePack).toHaveBeenCalledWith('g1-math');
    expect(screen.getByTestId('packs-message').textContent).toContain('学習の記録は残っています');
  });

  it('進み具合だけの知らせでは状態を読み直さず、始まり・終わりでは読み直す。終わった行は取得済み', async () => {
    await renderTab([st('g1-math', 'not-downloaded')]);
    expect(mocks.listPackStatus).toHaveBeenCalledTimes(1);
    // 始まり
    mocks.net.progress.set('g1-math', { packId: 'g1-math', doneBytes: 0, totalBytes: 1000 });
    await act(async () => notify(true));
    expect(mocks.listPackStatus).toHaveBeenCalledTimes(2);
    // 進み具合だけ。99.9% でも 100% とは出さない
    mocks.net.progress.set('g1-math', { packId: 'g1-math', doneBytes: 999, totalBytes: 1000 });
    await act(async () => notify(false));
    expect(mocks.listPackStatus).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('pack-progress-g1-math').textContent).toContain('99%');
    // 終わり（読み直しは済む前）。古い状態に戻らず、取得のボタンも出さない
    mocks.net.progress.delete('g1-math');
    mocks.net.finished.add('g1-math');
    mocks.listPackStatus.mockImplementationOnce(() => {
      expect(screen.queryByTestId('pack-download-g1-math')).toBeNull();
    });
    await act(async () => notify(true));
    expect(mocks.listPackStatus).toHaveBeenCalledTimes(3);
    expect(screen.queryByTestId('pack-download-g1-math')).toBeNull();
    expect(screen.getByTestId('pack-state-g1-math').textContent).toBe('取得済み');
  });

  it('取得を終えたあと、読み直しが ready と日時を返したら、行は日時つきの取得済み', async () => {
    await renderTab([st('g1-math', 'not-downloaded')]);
    mocks.net.finished.add('g1-math');
    mocks.statuses = [st('g1-math', 'ready')];
    await act(async () => notify(true));
    expect(screen.getByTestId('pack-state-g1-math').textContent).toMatch(/^取得済み（.+）$/);
  });

  it('packLabel', () => {
    expect(packLabel('g3-sansu')).toBe('小3 算数');
    expect(packLabel('kanji-g12')).toBe('漢字（小1・小2）');
    expect(packLabel('_sample-a')).toBe('見本 A（テスト用）');
    expect(packLabel('g1-ja')).toBe('小1 国語');
    expect(packLabel('g6-math')).toBe('小6 算数');
    expect(packLabel('en-g34')).toBe('英語（小3・小4）');
    expect(packLabel('en-g56')).toBe('英語（小5・小6）');
    expect(packLabel('life-g12')).toBe('生活（小1・小2）');
    expect(packLabel('prog-g16')).toBe('プログラミング（小1〜小6）');
    expect(packLabel('sci-g34')).toBe('理科（小3・小4）');
    expect(packLabel('soc-g56')).toBe('社会（小5・小6）');
    expect(packLabel('en-pre')).toBe('幼児の英語');
    expect(packLabel('zz')).toBe('zz');
  });
});
