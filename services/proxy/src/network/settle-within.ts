// 責務: 外部の操作（印・guard・nft）の完了を期限つきで待つ共通の関数。期限までに結果が無い・失敗したときは undefined を返す（確認できなかったこと）。

/**
 * 目的: 操作の結果を、期限の中で待つ。操作そのものは止めない（期限のあとも、操作は後から終わりうる）。
 * 入力: run（操作。同期に例外を投げても、非同期に失敗しても構わない）、ms（待つ時間の上限。0 以下なら即座に期限切れ）。
 * 出力: 操作の結果。期限切れ・例外のときは undefined。タイマーは必ず後始末する。
 * 例: const saved = await settleWithin(() => store.markBlocked().then(() => true), 400) // 期限切れなら undefined
 */
export async function settleWithin<T>(run: () => Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
  });
  try {
    return await Promise.race([Promise.resolve().then(run).catch(() => undefined), expired]);
  } finally {
    clearTimeout(timer);
  }
}
