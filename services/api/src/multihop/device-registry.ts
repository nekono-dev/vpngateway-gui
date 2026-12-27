// 責務: 段ごとのデバイスの識別の項目（番号・提供元・役割・段の名前・MAC）を永続保存し、登録後の変更を拒否する。イメージや保存領域はベンダーの宣言で決まるため記録しない。

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

// 段の役割。出口（exit）は経路の最後の段、入口（hop）はそれより前の段。登録の時点で決まり、変えられない。
export type DeviceRole = "exit" | "hop";

// デバイスの識別の項目。出口の段の名前は "exit"。
export interface DeviceRecord {
  deviceId: string;
  provider: string;
  role: DeviceRole;
  hopId: string;
  mac: string;
}

export type DeviceRegistration = DeviceRecord;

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

  // 同じ内容の再登録は既存の記録を返す。内容が違えば変更として拒否する。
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
      if (existing.mac !== input.mac || existing.provider !== input.provider || existing.hopId !== input.hopId) {
        throw new Error("登録済みデバイスの MAC・提供元・段の名前は変更できません");
      }
      return { ...existing };
    }
    if ([...records.values()].some((record) => record.mac === input.mac)) {
      throw new Error("MAC はデバイス間で一意である必要があります");
    }
    const record: DeviceRecord = { deviceId: input.deviceId, provider: input.provider, role: input.role, hopId: input.hopId, mac: input.mac };
    records.set(record.deviceId, record);
    await this.persist();
    return { ...record };
  }

  // 登録を消す。容器の削除とログアウトを終えた後にだけ呼ぶ。登録が無ければ何もしない。
  async remove(deviceId: string): Promise<void> {
    await this.load();
    const records = this.records as Map<string, DeviceRecord>;
    if (!records.delete(deviceId)) return;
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
