// 責務: 自動更新（compose/auto-update.sh）の動作確認（update 群）。試験用の main へコミットを進め、更新・見送り・失敗からの復帰を、LAN クライアントの通信とコンテナの版で確かめる。
// 前の試験の結果（稼働中の版と VPN の接続）を引き継いで、上から順に実行する。

import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { test, expect } from "@playwright/test";
import { API_BASE_URL, apiClient, runnerContainer } from "../../fixtures/stack";
import { connectVpn, ECHO_URL, ensureAdminLogin, lanFetch, loginVpn, patchConfig, VPN_EGRESS_IP } from "../../fixtures/gateway";

const SRC = "/srv/update/src";
const INSTALL = "/opt/vpngwgui";
const WORK = "/var/lib/vpngwgui-auto-update";
const API_PORT = 18099;
// 試験を短くするため、確認の時間を縮める。
const ENV = [
  "UPDATE_GIT_URL=/srv/update/origin.git", `UPDATE_API_URL=http://127.0.0.1:${API_PORT}`,
  "UPDATE_SETTLE_SECONDS=12", "UPDATE_VERIFY_SECONDS=90", "UPDATE_MIN_FREE_KB=1000000",
];

let github: Server;
// 合格の印を付けたコミット。
const passed = new Set<string>();

const sudo = (...args: string[]) => execFileSync("sudo", args, { encoding: "utf8" }).trim();
const git = (...args: string[]) => execFileSync("git", ["-C", SRC, ...args], { encoding: "utf8" }).trim();
const work = (name: string) => sudo("sh", "-c", `cat ${WORK}/${name} 2>/dev/null || true`);
const lastResult = () => work("history").split("\n").at(-1) ?? "";
const container = (name: string) => sudo("docker", "inspect", "-f", "{{.Id}} {{.State.StartedAt}}", name);
const versions = () => ({ web: container("vpngwgui-web-1"), api: container("vpngwgui-api-1"), proxy: container("vpngwgui-proxy-1"), slot: container(runnerContainer("protonvpn")) });

/** 試験用の main へコミットを 1 つ進める。ok が真なら、合格の印を付ける。 */
function advance(message: string, change: () => void, ok = true): string {
  change();
  git("commit", "-qam", message);
  git("push", "-q", "origin", "main");
  const commit = git("rev-parse", "HEAD");
  if (ok) passed.add(commit);
  return commit;
}

/** 更新を実行し、終了コードを返す（出力は試験の記録に残す）。偽の GitHub がこのプロセスの中にあるため、非同期で待つ。 */
function update(...args: string[]): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn("sudo", ["env", ...ENV, "sh", `${INSTALL}/compose/auto-update.sh`, ...args], { stdio: "inherit" });
    child.on("close", (code) => resolve(code));
  });
}

async function systemctlStart(unit: string): Promise<number | null> {
  return new Promise((resolve) => spawn("sudo", ["systemctl", "start", unit], { stdio: "inherit" }).on("close", resolve));
}

/** LAN クライアントの通信が、VPN の出口から出るまで待つ。 */
async function expectVpn(): Promise<void> {
  await expect.poll(async () => {
    const res = await lanFetch(ECHO_URL);
    return res.ok ? res.body : res.error;
  }, { timeout: 60_000, intervals: [2_000] }).toBe(VPN_EGRESS_IP);
}

test.describe.configure({ mode: "serial" });
test.setTimeout(10 * 60 * 1000);

test.beforeAll(async () => {
  github = createServer((req, res) => {
    const commit = /\/commits\/([0-9a-f]{40})\/check-runs/.exec(req.url ?? "")?.[1] ?? "";
    const runs = passed.has(commit) ? [{ name: "main-ready", conclusion: "success", app: { slug: "github-actions" } }] : [];
    res.setHeader("content-type", "application/json").end(JSON.stringify({ check_runs: runs }));
  }).listen(API_PORT, "127.0.0.1");
  const client = apiClient();
  await ensureAdminLogin(client);
  await loginVpn(client);
  await patchConfig(client, { transparentGatewayEnabled: true, killSwitch: true, explicitProxyEnabled: false, dnsRelayEnabled: false, excludedDomains: [] });
  await connectVpn(client);
  await expectVpn();
});

test.afterAll(() => { github.close(); });

test("合格の印が無い版は見送る", async () => {
  const before = versions();
  advance("untested", () => appendFileSync(join(SRC, "web/index.html"), "<!-- untested -->\n"), false);
  expect(await update("run")).toBe(0);
  expect(lastResult()).toContain("skipped");
  expect(versions()).toEqual(before);
});

test("手動で設置した版から、全部の部品が変わる版へ更新し、VPN の接続が戻る", async () => {
  const before = versions();
  const commit = advance("all", () => {
    appendFileSync(join(SRC, "proxy/src/server.ts"), "\nconsole.log(\"update-marker\");\n");
    appendFileSync(join(SRC, "web/index.html"), "<!-- marker-all -->\n");
  });
  // 定期実行と同じく、systemd から（端末の無い状態で）動かす。
  expect(await update("enable")).toBe(0);
  const dropIn = "/etc/systemd/system/vpngwgui-auto-update.service.d";
  sudo("sh", "-c", `mkdir -p ${dropIn} && printf '[Service]\\n${ENV.map((value) => `Environment=${value}\\n`).join("")}' > ${dropIn}/e2e.conf && systemctl daemon-reload`);
  expect(sudo("systemctl", "is-enabled", "vpngwgui-auto-update.timer")).toBe("enabled");
  expect(await systemctlStart("vpngwgui-auto-update.service")).toBe(0);
  expect(lastResult()).toContain("updated");
  expect(work("installed")).toBe(commit);
  await expectVpn();
  const after = versions();
  expect(after.proxy).not.toBe(before.proxy);
  expect(after.slot).not.toBe(before.slot);
  expect(await (await fetch(API_BASE_URL)).text()).toContain("marker-all");
  // 同じ版では、何もしない。
  expect(await update("run")).toBe(0);
  expect(lastResult()).toContain("current");
  expect(versions()).toEqual(after);
});

test("画面だけの変更では、通信を扱う部品を作り直さず、LAN の通信も途切れない", async () => {
  const before = versions();
  advance("web", () => appendFileSync(join(SRC, "web/index.html"), "<!-- marker-web -->\n"));
  let running = true;
  let failures = 0;
  let requests = 0;
  const traffic = (async () => {
    while (running) {
      const res = await lanFetch(ECHO_URL);
      requests += 1;
      if (!res.ok || res.body !== VPN_EGRESS_IP) failures += 1;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  })();
  const code = await update("run");
  running = false;
  await traffic;
  expect(code).toBe(0);
  const after = versions();
  expect(after.web).not.toBe(before.web);
  expect({ proxy: after.proxy, slot: after.slot }).toEqual({ proxy: before.proxy, slot: before.slot });
  console.log(`更新中の LAN の通信: ${requests} 回のうち失敗 ${failures} 回`);
  expect(requests).toBeGreaterThan(20);
  expect(failures).toBe(0);
});

test("イメージを作れない版では、稼働中の版に触れない", async () => {
  const before = versions();
  const file = join(SRC, "web/Dockerfile");
  const original = readFileSync(file, "utf8");
  advance("broken build", () => writeFileSync(file, `${original}\nRUN false\n`));
  expect(await update("run")).toBe(1);
  expect(lastResult()).toContain("failed");
  expect(versions()).toEqual(before);
  await expectVpn();
  advance("fix build", () => writeFileSync(file, original), false);
});

test("起動できない版は元へ戻し、VPN の接続も戻り、定期実行では同じ版を繰り返さない", async () => {
  const installed = work("installed");
  const file = join(SRC, "api/src/main.ts");
  const original = readFileSync(file, "utf8");
  advance("broken api", () => {
    writeFileSync(file, `process.exit(1);\n${original}`);
    appendFileSync(join(SRC, "proxy/src/server.ts"), "\nconsole.log(\"broken-marker\");\n");
    appendFileSync(join(SRC, "vendors/protonvpn/profile.json"), "\n");
  });
  expect(await update("run")).toBe(1);
  expect(lastResult()).toContain("rolled_back");
  expect(work("installed")).toBe(installed);
  expect(sudo("cat", `${INSTALL}/api/src/main.ts`)).toBe(original.trim());
  await expectVpn();
  const after = versions();
  expect(await systemctlStart("vpngwgui-auto-update.service")).toBe(0);
  expect(lastResult()).toContain("skipped");
  expect(versions()).toEqual(after);
  advance("fix api", () => writeFileSync(file, original), false);
});

test("入れ替えの途中で強制終了しても、起動時の復旧で元へ戻る", async () => {
  const installed = work("installed");
  const base = sudo("cat", `${INSTALL}/web/index.html`);
  const commit = advance("interrupted", () => appendFileSync(join(SRC, "proxy/src/server.ts"), "\nconsole.log(\"interrupted-marker\");\n"));
  const running = update("run");
  // API を止めた後（配布物とイメージの入れ替えの最中）に、更新の処理を全部止める。
  await expect.poll(() => work("phase") === "swapping" && work("data_saved") === "1", { timeout: 180_000, intervals: [100] }).toBe(true);
  sudo("sh", "-c", "pkill -KILL -f '^sh /opt/vpngwgui/compose/auto-update.sh' ; pkill -KILL -f '[d]ocker compose -p vpngwgui' ; true");
  await running;
  expect(work("phase")).toBe("swapping");
  expect(await systemctlStart("vpngwgui-auto-update-recover.service")).toBe(0);
  expect(lastResult()).toContain("rolled_back");
  expect(work("phase")).toBe("idle");
  expect(work("installed")).toBe(installed);
  expect(work("rejected")).toBe(commit);
  expect(sudo("cat", `${INSTALL}/web/index.html`)).toBe(base);
  await expectVpn();
  // 手動の実行なら、見送った版をもう一度試せる。
  expect(await update("run")).toBe(0);
  expect(work("installed")).toBe(commit);
  await expectVpn();
});

test("ホスト準備が変わる版は知らせて止まり、手動の指定で反映できる", async () => {
  const before = versions();
  const commit = advance("host", () => appendFileSync(join(SRC, "compose/host-preparation/paths.sh"), "# host-marker\n"));
  expect(await systemctlStart("vpngwgui-auto-update.service")).not.toBe(0);
  expect(lastResult()).toContain("manual");
  expect(versions()).toEqual(before);
  expect(await update("run", "--with-host")).toBe(0);
  expect(work("installed")).toBe(commit);
  expect(sudo("cat", `${INSTALL}/compose/host-preparation/paths.sh`)).toContain("host-marker");
  await expectVpn();
});
