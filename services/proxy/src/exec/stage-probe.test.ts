// 責務: トンネルの応答の確認が、どれか 1 つの宛先の応答で「あり」とし、起動の失敗を「なし」と取り違えないことを確かめる。

import { createSocket } from "node:dgram";
import { expect, it, vi } from "vitest";
import { dnsAnswers, probeTunnel } from "./stage-probe.js";

const noReply = Object.assign(new Error("no reply"), { code: 1 });

it("最初の ping に応答があれば、ほかは確かめない。無ければ別の宛先と名前解決で確かめる", async () => {
  const dns = vi.fn(async () => false);
  const run = vi.fn(async () => "");
  expect(await probeTunnel(run, () => true, dns)).toBe(true);
  expect(run).toHaveBeenCalledOnce();
  expect(dns).not.toHaveBeenCalled();

  const dead = vi.fn(() => Promise.reject(noReply));
  expect(await probeTunnel(dead, () => true, dns)).toBe(false);
  expect(dead).toHaveBeenCalledTimes(2);
  expect(await probeTunnel(dead, () => true, async () => true)).toBe(true);
});

it("ping を起動できないときは、応答なしにせず例外にする", async () => {
  await expect(probeTunnel(() => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })), () => true, async () => false)).rejects.toThrow();
});

it("名前解決の問い合わせは、応答があれば真、無ければ時間切れで偽になる", async () => {
  const server = createSocket("udp4");
  let reply = true;
  server.on("message", (message, from) => { if (reply) server.send(message, from.port, from.address); });
  await new Promise<void>((resolve) => server.bind(0, "127.0.0.1", resolve));
  const { port } = server.address();
  expect(await dnsAnswers("127.0.0.1", port, 500)).toBe(true);
  reply = false;
  expect(await dnsAnswers("127.0.0.1", port, 100)).toBe(false);
  server.close();
});
