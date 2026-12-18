// 責務: 段コンテナへの既定の通信（UDS）の期限が、無通信時間ではなく要求全体の絶対期限であることを確かめる。
// 応答が少しずつ届き続けても、期限で打ち切ること。ソケットは、プロジェクト内の一時ディレクトリに作り、試験の後に消す。

import { createServer } from "node:http";
import { existsSync, unlinkSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { unixStageTransport } from "./stage-client.js";

describe("段への通信の期限（絶対期限）", () => {
  it("応答が 50 ミリ秒ごとに届き続けても、要求全体の期限（300 ミリ秒）で打ち切る", async () => {
    // テストは proxy/ で動くため、相対パスは 1 つ上のプロジェクト内の一時ディレクトリを指す（UDS のパス長の上限を超えないため）。
    const socket = `../.cc-sdd-bootstrap/tmp/trickle-${process.pid}.sock`;
    if (existsSync(socket)) unlinkSync(socket);
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      const timer = setInterval(() => res.write("x"), 50);
      res.on("close", () => clearInterval(timer));
    });
    await new Promise<void>((resolve) => server.listen(socket, () => resolve()));
    try {
      const started = Date.now();
      await expect(unixStageTransport(socket, "GET", "/stage/status", undefined, 300)).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (existsSync(socket)) unlinkSync(socket);
    }
  });
});
