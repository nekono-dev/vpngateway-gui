// 責務: 経路の操作と提供元の切替を 1 本の順番待ち（直列キュー）で実行する。前の処理が終わってから次を始め、前の失敗は後続に影響させない。

/** 処理を 1 本ずつ直列に実行する順番待ち。 */
export class OperationQueue {
  private tail: Promise<unknown> = Promise.resolve();

  /** 処理を順番待ちの最後に並べ、前の処理が終わってから実行する。処理の結果（失敗を含む）は呼び出し元へ返す。 */
  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(() => task());
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/** 経路の操作と提供元の切替が共有する順番待ち。 */
export const routeQueue = new OperationQueue();
