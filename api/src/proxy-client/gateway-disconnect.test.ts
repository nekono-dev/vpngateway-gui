// 責務: 要求の途中で Gateway の接続が切れても（proxy の再起動など）、API が落ちずに「使えない」エラーを返すことを確かめる。

import { expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProxyUnavailableError } from "../errors.js";

it("要求を受け取った直後に接続を切られたら、使えないエラーにする", async () => {
  const socketPath = join(mkdtempSync(join(tmpdir(), "vpngwgui-test-")), "gateway.sock");
  process.env.GATEWAY_SOCKET_PATH = socketPath;
  const { executeVendorCommand } = await import("./proxy-client.js");
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    // 要求の後は待ち受けをやめ、TLS かどうかの確認の接続も失敗させる。
    socket.once("data", () => {
      server.close();
      socket.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  await expect(executeVendorCommand("provider", { vendor: "v", binary: "b", resolvedArgv: [], timeoutMs: 1000 })).rejects.toBeInstanceOf(ProxyUnavailableError);
});
