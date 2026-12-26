// 責務: Web 実サーバの動作確認。/api への要求を API へ転送することを確かめる。

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startWebServer } from "./index.js";

const certPath = join(import.meta.dirname, "testdata", "web-test.crt");
const keyPath = join(import.meta.dirname, "testdata", "web-test.key");
const otherKeyPath = join(import.meta.dirname, "testdata", "other-test.key");
const runningServers: Awaited<ReturnType<typeof startWebServer>>[] = [];
const upstreamServers: HttpServer[] = [];

afterEach(async () => {
  await Promise.all(runningServers.splice(0).map((server) => server.close()));
  await Promise.all(upstreamServers.splice(0).map((server) => closeServer(server)));
});

describe("Web same-origin API proxy", () => {
  it("/api prefix を除去して HTTP API へ転送する", async () => {
    const upstream = createHttpServer((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ url: request.url, method: request.method }));
    });
    const upstreamPort = await listen(upstream);
    upstreamServers.push(upstream);

    const web = await startWebServer({ API_ORIGIN: `http://127.0.0.1:${upstreamPort}` }, { port: 0, host: "127.0.0.1" });
    runningServers.push(web);
    const webPort = (web.server.address() as AddressInfo).port;
    const response = await httpRequestJson(webPort, "/api/v1/probe?mode=ready");

    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ url: "/v1/probe?mode=ready", method: "GET" });
  });

  it("存在しないファイルには、画面の HTML ではなく 404 を返す", async () => {
    const web = await startWebServer({}, { port: 0, host: "127.0.0.1" });
    runningServers.push(web);
    const webPort = (web.server.address() as AddressInfo).port;

    expect((await httpRequestJson(webPort, "/apple-touch-icon.png?v=1")).statusCode).toBe(404);
  });

});

function request(requester: typeof httpRequest | typeof httpsRequest, port: number): Promise<{ statusCode: number }> {
  return new Promise((resolve, reject) => {
    const req = requester({ host: "127.0.0.1", port, path: "/", rejectUnauthorized: false }, (res) => {
      res.resume();
      res.on("end", () => resolve({ statusCode: res.statusCode ?? 0 }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function unusedPort(): Promise<number> {
  const { createServer } = await import("node:net");
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function listen(server: HttpServer, port = 0): Promise<number> {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: HttpServer): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function httpRequestJson(port: number, path: string): Promise<{ statusCode: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body: unknown;
        try { body = JSON.parse(text); } catch { body = text; }
        resolve({ statusCode: res.statusCode ?? 0, body });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

async function expectConnectionRefused(port: number): Promise<void> {
  await expect(new Promise<void>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, timeout: 500 }, (res) => {
      res.resume();
      reject(new Error(`unexpected listener returned ${res.statusCode}`));
    });
    req.on("error", (error) => error.message.includes("ECONNREFUSED") ? resolve() : reject(error));
    req.end();
  })).resolves.toBeUndefined();
}
