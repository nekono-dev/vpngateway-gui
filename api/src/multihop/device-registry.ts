// 責務: 段ごとのデバイス識別情報とログイン状態を永続保存し、不変値の変更を拒否する。

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

// 段の役割。出口（exit）は経路の最後の段、入口（hop）はそれより前の段。登録の時点で決まり、変えられない。
export type DeviceRole = "exit" | "hop";

export interface DeviceRecord {
  deviceId: string;
  provider: string;
  role: DeviceRole;
  mac: string;
  volume: string;
  runnerSlot: string;
  runnerImage: string;
  runnerNetwork: string;
  dataPath: string;
  loginState: "loggedIn" | "notLoggedIn" | "unknown";
}

export interface DeviceRegistration {
  deviceId: string;
  provider: string;
  role: DeviceRole;
  mac: string;
  volume: string;
  runnerSlot: string;
  runnerImage: string;
  runnerNetwork: string;
  dataPath: string;
}

export class DeviceRegistry {
  private records: Map<string, DeviceRecord> | undefined;
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async get(deviceId: string): Promise<DeviceRecord | undefined> {
    await this.load();
    const record = this.records?.get(deviceId);
    return record ? { ...record } : undefined;
  }

  async list(provider?: string): Promise<DeviceRecord[]> {
    await this.load();
    return [...(this.records?.values() ?? [])]
      .filter((record) => provider === undefined || record.provider === provider)
      .map((record) => ({ ...record }));
  }

  async register(input: DeviceRegistration): Promise<DeviceRecord> {
    await this.load();
    const records = this.records as Map<string, DeviceRecord>;
    if (input.role !== "exit" && input.role !== "hop") {
      throw new Error("役割は exit か hop で指定してください");
    }
    const existing = records.get(input.deviceId);
    if (existing) {
      if (existing.role !== input.role) {
        throw new Error("登録済みデバイスの役割は変更できません");
      }
      if (existing.mac !== input.mac || existing.volume !== input.volume) {
        throw new Error("登録済みデバイスの MAC と volume は変更できません");
      }
      if (existing.provider !== input.provider || existing.runnerSlot !== input.runnerSlot || existing.runnerImage !== input.runnerImage || existing.runnerNetwork !== input.runnerNetwork || existing.dataPath !== input.dataPath) {
        throw new Error("登録済みデバイスの宣言値は変更できません");
      }
      return { ...existing };
    }
    if ([...records.values()].some((record) => record.mac === input.mac || record.volume === input.volume || record.runnerSlot === input.runnerSlot)) {
      throw new Error("MAC・volume・runnerSlot はデバイス間で一意である必要があります");
    }
    const record: DeviceRecord = { ...input, loginState: "unknown" };
    records.set(record.deviceId, record);
    await this.persist();
    return { ...record };
  }

  async setLoginState(deviceId: string, loginState: DeviceRecord["loginState"]): Promise<void> {
    await this.load();
    const record = (this.records as Map<string, DeviceRecord>).get(deviceId);
    if (!record) throw new Error("未登録の deviceId です");
    record.loginState = loginState;
    await this.persist();
  }

  private async load(): Promise<void> {
    if (this.records) return;
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8")) as DeviceRecord[];
      this.records = new Map(parsed.map((record) => [record.deviceId, record]));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.records = new Map();
    }
  }

  private async persist(): Promise<void> {
    const write = async (): Promise<void> => {
      await mkdir(dirname(this.filePath), { recursive: true });
      const temporaryPath = `${this.filePath}.tmp`;
      await writeFile(temporaryPath, `${JSON.stringify([...(this.records as Map<string, DeviceRecord>).values()], null, 2)}\n`, { mode: 0o600 });
      await rename(temporaryPath, this.filePath);
    };
    this.pending = this.pending.then(write);
    await this.pending;
  }
}
