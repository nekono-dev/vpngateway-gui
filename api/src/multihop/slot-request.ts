// 責務: 段コンテナの用意を原子的な依頼ファイルで要求し、応答または timeout を返す。

import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface SlotRequestInput {
  requestId: string;
  chainId: string;
  hopId: string;
  position: number;
  deviceId: string;
  provider: string;
  mac: string;
  volume: string;
  runnerSlot: string;
  runnerImage: string;
  runnerNetwork: string;
  dataPath: string;
  createdAt: string;
}

export type SlotResponse = { status: "done" } | { status: "failed" | "rejected"; reason: string };
export type SlotRequestResult = SlotResponse | { status: "timeout" };

export interface SlotRequestOptions {
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  intervalMs?: number;
  timeoutMs?: number;
}

export class SlotRequest {
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;

  constructor(private readonly requestDirectory: string, private readonly responseDirectory: string, options: SlotRequestOptions = {}) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.intervalMs = options.intervalMs ?? 1_000;
    this.timeoutMs = options.timeoutMs ?? 180_000;
  }

  async request(input: SlotRequestInput): Promise<SlotRequestResult> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.requestId)) throw new Error("requestId の形式が不正です");
    await mkdir(this.requestDirectory, { recursive: true });
    const requestPath = join(this.requestDirectory, `${input.requestId}.json`);
    const temporaryPath = `${requestPath}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(input)}\n`, { mode: 0o600, flag: "wx" });
    try {
      await link(temporaryPath, requestPath);
    } finally {
      await unlink(temporaryPath).catch(() => undefined);
    }

    const startedAt = this.now();
    const responsePath = join(this.responseDirectory, `${input.requestId}.json`);
    while (true) {
      try {
        return JSON.parse(await readFile(responsePath, "utf8")) as SlotResponse;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const elapsed = this.now() - startedAt;
      if (elapsed > this.timeoutMs) break;
      await this.sleep(this.intervalMs);
    }
    return { status: "timeout" };
  }
}
