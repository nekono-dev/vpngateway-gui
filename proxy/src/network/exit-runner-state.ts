// 責務: 選択中 runner の profile 宣言と制御 UDS の status 応答から、出口 gateway 状態を取得する。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { request } from "node:http";

interface Profile {
  binary?: string;
  gatewayNetwork?: { bridgeIface?: string; runnerAddress?: string };
  actions?: { status?: { argv?: string[]; timeoutMs?: number } };
  output?: { connectedPattern?: string };
}

function readProfile(providerId: string): Profile {
  if (!/^[a-z0-9-]{1,64}$/.test(providerId)) throw new Error("invalid provider id");
  return JSON.parse(readFileSync(join(process.env.VENDORS_DIR ?? "/etc/vpngwgui/vendors", providerId, "profile.json"), "utf8")) as Profile;
}

export async function readExitRunnerState(providerId?: string): Promise<{ connected: boolean; bridgeIface: string; address: string } | undefined> {
  try {
    if (!providerId) return undefined;
    const profile = readProfile(providerId);
    const bridgeIface = profile.gatewayNetwork?.bridgeIface;
    const address = profile.gatewayNetwork?.runnerAddress;
    const binary = profile.binary;
    const action = profile.actions?.status;
    const argv = action?.argv;
    if (!bridgeIface || !address || !binary || !argv || argv.some((arg) => arg.includes("%"))) return undefined;
    const body = JSON.stringify({ vendor: providerId, binary, resolvedArgv: argv, timeoutMs: action.timeoutMs ?? 8000 });
    const response = await new Promise<{ status: number; output: string }>((resolve, reject) => {
      const req = request({ socketPath: join(process.env.CTL_SOCKET_DIR ?? "/var/run/vpngw-ctl", `runner-${providerId}.sock`), path: "/exec", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
        let output = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => { output += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, output }));
      });
      req.setTimeout(action.timeoutMs ?? 8000, () => req.destroy(new Error("runner status timeout")));
      req.on("error", reject);
      req.end(body);
    });
    if (response.status !== 200) return undefined;
    const result = JSON.parse(response.output) as { exitCode?: number | null; stdout?: string };
    if (result.exitCode !== 0 || typeof result.stdout !== "string" || !profile.output?.connectedPattern) return undefined;
    return { connected: new RegExp(profile.output.connectedPattern, "i").test(result.stdout), bridgeIface, address };
  } catch {
    return undefined;
  }
}
