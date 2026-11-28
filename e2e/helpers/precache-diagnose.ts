import type { Page } from '@playwright/test';

/**
 * 最初の準備の待ちが時間切れになったとき、失敗の文に添える「準備の様子」を集める。
 * ページが閉じている・評価に失敗したときも投げず、その旨を返す。
 */
export async function precacheDiagnose(page: Page): Promise<unknown> {
  try {
    if (page.isClosed()) return { error: 'ページが閉じている' };
    return await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      const names = await caches.keys();
      const cacheCounts: Record<string, number> = {};
      for (const name of names) {
        cacheCounts[name] = (await (await caches.open(name)).keys()).length;
      }
      const lines = (document.body?.innerText ?? '')
        .split('\n')
        .filter((l) => l.includes('準備') || l.includes('じゅんび'))
        .slice(0, 3);
      return {
        sw: reg
          ? {
              active: reg.active?.state ?? null,
              installing: reg.installing?.state ?? null,
              waiting: reg.waiting?.state ?? null,
            }
          : null,
        cacheCounts,
        prepareLines: lines,
        controller: navigator.serviceWorker.controller !== null,
      };
    });
  } catch (e) {
    return { error: `評価に失敗: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** fn が投げたら、元のエラーの文に「準備の様子: <JSON>」を足して投げ直す */
export async function withPrecacheDiagnosis<T>(page: Page, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const info = JSON.stringify(await precacheDiagnose(page));
    const err = e instanceof Error ? e : new Error(String(e));
    err.message = `${err.message}\n準備の様子: ${info}`;
    throw err;
  }
}
