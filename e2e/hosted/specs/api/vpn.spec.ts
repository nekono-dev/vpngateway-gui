// 責務: VPN アカウントのログインと、接続・切断の動作確認（stack 群・api）。
// ベンダーは protonvpn（モック CLI）。認証情報はモックが受け付ける値（実アカウントは使わない）。

import { test, expect } from "@playwright/test";
import { apiClient, loadAdmin } from "../../fixtures/stack";
import { firstLocationId } from "../../fixtures/gateway";

const MOCK_USER = "mock-user@example.test";
const MOCK_PASSWORD = "mock-password";

type SessionBody = { loggedIn?: boolean; plan?: { id: string } };
type ConnectionBody = { status: "connected" | "disconnected"; locationId?: string };

test("VPN にログインし、選んだ都市へ接続してから切断できる", async () => {
  test.setTimeout(5 * 60 * 1000);
  const client = apiClient();
  const admin = await loadAdmin();
  expect((await client.post("/v1/operator/session", admin)).ok, "管理者のログインに失敗").toBe(true);
  expect((await client.put("/v1/providers/active", { providerId: "protonvpn" })).ok, "プロバイダの切り替えに失敗").toBe(true);

  const login = await client.post("/v1/session", { username: MOCK_USER, password: MOCK_PASSWORD, twoFactorCode: "123456" });
  expect(login.ok, "VPN のログインに失敗").toBe(true);
  const session = await client.get<SessionBody>("/v1/session");
  expect(session.ok && session.body.loggedIn).toBe(true);

  const id = await firstLocationId(client);
  const connect = await client.put<ConnectionBody>("/v1/connection", { connect: true, locationId: id });
  expect(connect.ok, `接続に失敗: ${JSON.stringify(connect)}`).toBe(true);
  const connected = await client.get<ConnectionBody>("/v1/connection");
  expect(connected.ok && connected.body.status).toBe("connected");

  const disconnect = await client.put<ConnectionBody>("/v1/connection", { connect: false });
  expect(disconnect.ok, "切断に失敗").toBe(true);
  const disconnected = await client.get<ConnectionBody>("/v1/connection");
  expect(disconnected.ok && disconnected.body.status).toBe("disconnected");
});
