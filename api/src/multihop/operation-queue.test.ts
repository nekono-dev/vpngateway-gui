// 責務: 経路の操作と提供元の切替を 1 本の順番待ちで直列に実行することを確かめる（前の処理が終わってから次を始める）。

import { describe, expect, it } from "vitest";
import { OperationQueue } from "./operation-queue.js";

function gate() {
  let open: () => void = () => {};
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { passed, open };
}

describe("OperationQueue", () => {
  it("同時に投げた処理は、前の処理が終わってから次を始める", async () => {
    const queue = new OperationQueue();
    const events: string[] = [];
    const first = gate();
    const a = queue.run(async () => {
      events.push("a:start");
      await first.passed;
      events.push("a:end");
      return "A";
    });
    const b = queue.run(async () => {
      events.push("b:start");
      return "B";
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual(["a:start"]);
    first.open();
    expect(await Promise.all([a, b])).toEqual(["A", "B"]);
    expect(events).toEqual(["a:start", "a:end", "b:start"]);
  });

  it("前の処理が失敗しても、後の処理は実行され、失敗は呼び出し元へ返る", async () => {
    const queue = new OperationQueue();
    const failing = queue.run(async () => {
      throw new Error("boom");
    });
    const next = queue.run(async () => "ok");
    await expect(failing).rejects.toThrow("boom");
    expect(await next).toBe("ok");
  });
});
