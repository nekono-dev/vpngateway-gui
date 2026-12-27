// 責務: stack 群の試験で使う共通部品。Web 公開 origin の API 接続と、管理者資格情報の共有を担う。
// 管理者の資格情報は、ui 群が作って作業場所（git の対象外）へ書き、api 群が読む。成果物には含めない。

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createApiClient, type ApiClient } from "../../common/api-client";
import type { AdminCredentials } from "./admin";

/** 作業場所（provision.sh の E2E_WORK_DIR）。 */
export const WORK = "e2e/hosted/.work";
/** Web 公開 origin。共通 client が `/api/v1/...` を付ける。 */
export const API_BASE_URL = `http://127.0.0.1:${process.env.E2E_WEB_PORT ?? "18080"}`;

/** 目的: Web 公開 origin を使う API client を作る。 */
export function apiClient(): ApiClient {
  return createApiClient({ baseUrl: API_BASE_URL });
}

/** 目的: ui 群が作った管理者の資格情報を、作業場所へ書く（権限 0600）。 */
export async function saveAdmin(credentials: AdminCredentials): Promise<void> {
  await mkdir(WORK, { recursive: true });
  await writeFile(join(WORK, "admin.json"), `${JSON.stringify(credentials)}\n`, { encoding: "utf8", mode: 0o600 });
}

/** 目的: 作業場所から、管理者の資格情報を読む（無ければ例外）。 */
export async function loadAdmin(): Promise<AdminCredentials> {
  return JSON.parse(await readFile(join(WORK, "admin.json"), "utf8")) as AdminCredentials;
}

/**
 * 目的: 出口（exit）の段コンテナの名前を返す。段コンテナは常駐処理（slot-worker）が作り、名前は `vpngwgui-slot-<deviceId>`。
 * 理由: 旧ランナーの固定名（`vpngwgui-runner-<ID>-1`）は、起動数 0 のため存在しない。
 * deviceId は services/api/src/multihop/device-service.ts と同じ式（sha256("exit:<提供元>") の先頭 11 桁）で求める。
 */
export function runnerContainer(vendor: "protonvpn" | "adguardvpn"): string {
  const deviceId = createHash("sha256").update(`exit:${vendor}`).digest("hex").slice(0, 11);
  return `vpngwgui-slot-${deviceId}`;
}

/** 目的: モック CLI の状態の置き場（段コンテナの保存領域の中。profile.json の slotRuntime と Dockerfile の MOCKVPN_STATE_DIR に一致）。 */
export function mockStateDir(vendor: "protonvpn" | "adguardvpn"): string {
  return vendor === "protonvpn" ? "/home/vpngwgui/.config/Proton" : "/home/vpngwgui/.local/share/adguardvpn-cli";
}

/**
 * 目的: モック CLI の制御（障害の注入）を、段コンテナの状態の置き場へ書く。
 * 入力: vendor、control（制御の内容。空オブジェクトで制御を解除する）。
 * 出力: なし（書けなければ例外）。
 */
export async function setMockControl(vendor: "protonvpn" | "adguardvpn", control: Record<string, unknown>): Promise<void> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const json = JSON.stringify(control);
  await run("sudo", ["docker", "exec", runnerContainer(vendor), "sh", "-c", `printf '%s' '${json}' > ${mockStateDir(vendor)}/${vendor}.control.json`]);
}

/**
 * 目的: 段コンテナ（常駐処理が作る。label vpngwgui.slot）を消す。保存領域を使用中のままだと compose down -v で削除できないため、
 * 初期状態へ戻す手順（down -v）の前に呼ぶ。
 */
export async function removeSlotContainers(): Promise<void> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const { stdout } = await run("docker", ["ps", "-aq", "--filter", "label=vpngwgui.slot"]);
  const ids = stdout.split("\n").filter((id) => id.trim() !== "");
  if (ids.length > 0) await run("docker", ["rm", "-f", ...ids]);
}
