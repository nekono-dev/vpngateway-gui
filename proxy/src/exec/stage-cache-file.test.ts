// 責務: 宣言された一覧キャッシュの置き場からのファイル読み取り（POST /stage/cache-file）を試験する。置き場の外・記号リンクの脱出・通常ファイル以外・上限超えを拒否することを確かめる。
// 試験のファイルは、このワークツリーの .cc-sdd-bootstrap/tmp の下に作る（/tmp は使わない）。

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_FILE_MAX_BYTES, handleStageCacheFile } from "./stage-cache-file.js";

const workRoot = fileURLToPath(new URL("../../../.cc-sdd-bootstrap/tmp/", import.meta.url));
let base: string;
let cacheRoot: string;
let outside: string;
let server: Server;
let port: number;
let declared: string | undefined;

beforeAll(async () => {
  mkdirSync(workRoot, { recursive: true });
  base = mkdtempSync(join(workRoot, "cache-file-"));
  cacheRoot = join(base, "cache", "Proton");
  outside = join(base, "outside");
  mkdirSync(join(cacheRoot, "VPN"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(cacheRoot, "VPN", "serverlist.json"), '{"LogicalServers":[]}');
  writeFileSync(join(outside, "secret.txt"), "SECRET");
  // 記号リンクの脱出: 置き場の中の名前が、外のファイルやディレクトリを指す。
  symlinkSync(join(outside, "secret.txt"), join(cacheRoot, "leak.txt"));
  symlinkSync(outside, join(cacheRoot, "VPN", "escape-dir"));
  // 置き場の中を指す記号リンクは許す（実体が置き場の下にある）。
  symlinkSync(join(cacheRoot, "VPN", "serverlist.json"), join(cacheRoot, "VPN", "inside-link.json"));
  // 通常ファイル以外（ディレクトリ・FIFO）と、上限を超えるファイル。
  mkdirSync(join(cacheRoot, "VPN", "dir.json"));
  execFileSync("mkfifo", [join(cacheRoot, "VPN", "pipe.json")]);
  writeFileSync(join(cacheRoot, "VPN", "big.json"), Buffer.alloc(CACHE_FILE_MAX_BYTES + 1, 0x61));

  server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/stage/cache-file") {
      void handleStageCacheFile(req, res, declared);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
  rmSync(base, { recursive: true, force: true });
});

function post(body: string): Promise<{ status: number; contentType: string | undefined; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/stage/cache-file", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, contentType: res.headers["content-type"], body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("POST /stage/cache-file（宣言された置き場の下だけを読む）", () => {
  it("置き場の下の通常ファイルの中身を、そのままバイト列で返す", async () => {
    declared = cacheRoot;
    const result = await post(JSON.stringify({ path: "VPN/serverlist.json" }));
    expect(result.status).toBe(200);
    expect(result.contentType).toBe("application/octet-stream");
    expect(result.body.toString("utf8")).toBe('{"LogicalServers":[]}');
  });

  it("置き場の中を指す記号リンク（実体が置き場の下）は読める", async () => {
    declared = cacheRoot;
    const result = await post(JSON.stringify({ path: "VPN/inside-link.json" }));
    expect(result.status).toBe(200);
    expect(result.body.toString("utf8")).toBe('{"LogicalServers":[]}');
  });

  it("置き場の外を指す記号リンクは 404（外の中身を返さない）", async () => {
    declared = cacheRoot;
    const result = await post(JSON.stringify({ path: "leak.txt" }));
    expect(result.status).toBe(404);
    expect(result.body.toString("utf8")).not.toContain("SECRET");
  });

  it("途中のディレクトリが外へ向く記号リンクでも 404（開いた先の実体で判定する）", async () => {
    declared = cacheRoot;
    const result = await post(JSON.stringify({ path: "VPN/escape-dir/secret.txt" }));
    expect(result.status).toBe(404);
    expect(result.body.toString("utf8")).not.toContain("SECRET");
  });

  it.each([
    ["絶対パス", "/etc/passwd"],
    ["親への移動", "../outside/secret.txt"],
    ["途中の親への移動", "VPN/../../outside/secret.txt"],
    ["空白を含む名前", "VPN/serverlist .json"],
    ["`-` で始まる名前", "-VPN"],
  ])("%s は 400 で、読まない", async (_name, path) => {
    declared = cacheRoot;
    const result = await post(JSON.stringify({ path }));
    expect(result.status).toBe(400);
    expect(result.body.toString("utf8")).not.toContain("SECRET");
  });

  it("存在しないファイルは 404", async () => {
    declared = cacheRoot;
    const result = await post(JSON.stringify({ path: "VPN/none.json" }));
    expect(result.status).toBe(404);
  });

  it("ディレクトリは 404（通常ファイルだけを返す）", async () => {
    declared = cacheRoot;
    const result = await post(JSON.stringify({ path: "VPN/dir.json" }));
    expect(result.status).toBe(404);
  });

  it("FIFO は開いて待たず、404 で返す（読み取りで止まらない）", async () => {
    declared = cacheRoot;
    const result = await post(JSON.stringify({ path: "VPN/pipe.json" }));
    expect(result.status).toBe(404);
  });

  it("上限（4 MiB）を超えるファイルは 404 で、中身を返さない", async () => {
    declared = cacheRoot;
    const result = await post(JSON.stringify({ path: "VPN/big.json" }));
    expect(result.status).toBe(404);
    expect(result.body.length).toBeLessThan(1024);
  });

  it("置き場が宣言されていなければ 404（cache_not_declared）で、何も読まない", async () => {
    declared = undefined;
    const result = await post(JSON.stringify({ path: "VPN/serverlist.json" }));
    expect(result.status).toBe(404);
    expect(JSON.parse(result.body.toString("utf8"))).toEqual({ error: "cache_not_declared" });
  });

  it("置き場が相対パスなら宣言されていないものとして 404 で、読まない", async () => {
    declared = "cache/Proton";
    const result = await post(JSON.stringify({ path: "VPN/serverlist.json" }));
    expect(result.status).toBe(404);
    expect(JSON.parse(result.body.toString("utf8"))).toEqual({ error: "cache_not_declared" });
  });

  it.each([
    ["余分な項目", { path: "VPN/serverlist.json", root: "/" }],
    ["文字列でない値", { path: ["VPN/serverlist.json"] }],
    ["項目なし", {}],
  ])("%s は 400", async (_name, body) => {
    declared = cacheRoot;
    const result = await post(JSON.stringify(body));
    expect(result.status).toBe(400);
  });

  it("本文が 4 KiB を超えたら 413 で、読まない", async () => {
    declared = cacheRoot;
    const result = await post(`{"path":"VPN/serverlist.json"${" ".repeat(5000)}}`);
    expect(result.status).toBe(413);
  });
});
