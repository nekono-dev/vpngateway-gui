// 責務: SlotRequest が配置と削除の依頼を形式どおりに原子的に置き、応答の成功・失敗・時間切れを区別して返すことを確かめる。
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SlotRequest, type PlaceSlotRequest, type RemoveSlotRequest } from "./slot-request.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function paths(): Promise<{ root: string; requests: string; responses: string }> {
  const root = await mkdtemp(join(tmpdir(), "slot-request-"));
  directories.push(root);
  return { root, requests: join(root, "requests"), responses: join(root, "responses") };
}

// 利用者が送る値の既定。deviceId は 11 桁の小文字 16 進、MAC はユニキャスト。
const exit: RemoveSlotRequest & { role: "exit" } = {
  requestId: "req-exit",
  deviceId: "0a1b2c3d4e5",
  provider: "alpha",
  role: "exit",
  mac: "02:00:00:00:00:01",
};
const hop: RemoveSlotRequest & { role: "hop" } = {
  requestId: "req-hop",
  deviceId: "1f2e3d4c5b6",
  provider: "alpha",
  role: "hop",
  mac: "02:00:00:00:00:02",
};

// 時間を注入する。sleep の呼び出しごとに onSleep を呼ぶ（この時点で依頼は置かれている）。
function clock(onSleep: (attempt: number) => Promise<void> | void): { now: () => number; sleep: (milliseconds: number) => Promise<void> } {
  let now = 0;
  let attempt = 0;
  return {
    now: () => now,
    sleep: async (milliseconds) => {
      attempt += 1;
      now += milliseconds;
      await onSleep(attempt);
    },
  };
}

// 注入時計。応答は、この時計が at に達したとき（待ちの中で時刻が進むとき）に置く。読み取りの回数には依存しない。
// options.delay は、from 以降に始まった最初の待ちが extra だけ余計にかかることを表す（待ちが期限を越える場合の試験用）。
interface Arrival {
  at: number;
  body: { requestId: string; ok: boolean; error?: string };
}
function timedClock(responses: string, arrivals: Arrival[], options: { delay?: { from: number; extra: number } } = {}): { now: () => number; sleep: (milliseconds: number) => Promise<void> } {
  let now = 0;
  let delayed = false;
  const queue = [...arrivals].sort((a, b) => a.at - b.at);
  return {
    now: () => now,
    sleep: async (milliseconds) => {
      let extra = 0;
      if (options.delay && !delayed && now >= options.delay.from) {
        extra = options.delay.extra;
        delayed = true;
      }
      const target = now + milliseconds + extra;
      while (queue.length > 0 && queue[0].at <= target) {
        const arrival = queue.shift() as Arrival;
        now = Math.max(now, arrival.at);
        await respond(responses, arrival.body.requestId, JSON.stringify(arrival.body));
      }
      now = target;
    },
  };
}

async function respond(responses: string, requestId: string, body: string): Promise<void> {
  await mkdir(responses, { recursive: true });
  await writeFile(join(responses, `${requestId}.json`), body);
}

async function readRequest(requests: string, requestId: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(requests, `${requestId}.json`), "utf8")) as Record<string, unknown>;
}

describe("SlotRequest の配置", () => {
  it("待機の配置は、常駐処理が受け付ける形（requestId・action・deviceId・provider・role・mac）だけの依頼を置く", async () => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses, clock(async (attempt) => {
      if (attempt === 1) {
        await expect(readRequest(dirs.requests, "req-exit")).resolves.toEqual({ ...exit, action: "ensure" });
        await respond(dirs.responses, "req-exit", JSON.stringify({ requestId: "req-exit", ok: true }));
      }
    }));
    await expect(request.place(exit)).resolves.toEqual({ status: "done" });
  });

  it("経路の位置（placement）と再起動の指定を依頼に入れて置き、成功を返す", async () => {
    const dirs = await paths();
    const input: PlaceSlotRequest = { ...hop, placement: { position: 1, length: 3 }, restart: true };
    const request = new SlotRequest(dirs.requests, dirs.responses, clock(async (attempt) => {
      if (attempt === 1) {
        expect(await readRequest(dirs.requests, "req-hop")).toEqual({ ...hop, action: "ensure", placement: { position: 1, length: 3 }, restart: true });
        await respond(dirs.responses, "req-hop", JSON.stringify({ requestId: "req-hop", ok: true }));
      }
    }));
    await expect(request.place(input)).resolves.toEqual({ status: "done" });
  });

  it("常駐処理が ok:false と理由を返したら、失敗と理由を返す（成功とは区別する）", async () => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses, clock(async (attempt) => {
      if (attempt === 1) await respond(dirs.responses, "req-exit", JSON.stringify({ requestId: "req-exit", ok: false, error: "device registration does not match" }));
    }));
    await expect(request.place(exit)).resolves.toEqual({ status: "failed", error: "device registration does not match" });
  });

  it("応答が来ない間は 1 秒間隔で確認し、ちょうど 180 秒で timeout を返す（181 秒まで待たない）", async () => {
    const dirs = await paths();
    const intervals: number[] = [];
    let now = 0;
    const request = new SlotRequest(dirs.requests, dirs.responses, {
      now: () => now,
      sleep: async (milliseconds) => { intervals.push(milliseconds); now += milliseconds; },
    });
    await expect(request.place(exit)).resolves.toEqual({ status: "timeout" });
    expect(intervals.length).toBe(180);
    expect(intervals.every((interval) => interval === 1_000)).toBe(true);
    expect(now).toBe(180_000);
  });

  it("残り時間を超えて待たない（間隔 7 秒でも、最後は残りの 5 秒だけ待つ）", async () => {
    const dirs = await paths();
    const intervals: number[] = [];
    let now = 0;
    const request = new SlotRequest(dirs.requests, dirs.responses, {
      now: () => now,
      sleep: async (milliseconds) => { intervals.push(milliseconds); now += milliseconds; },
      intervalMs: 7_000,
    });
    await expect(request.place(exit)).resolves.toEqual({ status: "timeout" });
    expect(intervals.reduce((total, interval) => total + interval, 0)).toBe(180_000);
    expect(intervals[intervals.length - 1]).toBe(5_000);
  });

  it("179 秒の確認の後、179.5 秒に置かれた応答は採用する（応答の到着は注入時計の時刻で起こす）", async () => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses, timedClock(dirs.responses, [{ at: 179_500, body: { requestId: "req-exit", ok: true } }]));
    await expect(request.place(exit)).resolves.toEqual({ status: "done" });
  });

  it("期限（180 秒）より後の 180.5 秒に置かれた応答は採用せず、timeout を返す", async () => {
    const dirs = await paths();
    // 待ちは期限の 180 秒で止まり、180.5 秒の応答は読まれない
    const clockWithArrival = timedClock(dirs.responses, [{ at: 180_500, body: { requestId: "req-exit", ok: true } }]);
    const request = new SlotRequest(dirs.requests, dirs.responses, clockWithArrival);
    await expect(request.place(exit)).resolves.toEqual({ status: "timeout" });
    expect(clockWithArrival.now()).toBe(180_000);
  });

  it("期限後に起床しても、最終読み取りで見えた応答は採用する（待ちが 181.5 秒まで伸び、180.5 秒の応答を採用）", async () => {
    const dirs = await paths();
    // 1 回の待ちが 1.5 秒余計にかかる。応答は 180.5 秒に置かれ、期限（180 秒）の後の最終読み取りで見える
    const clockWithArrival = timedClock(dirs.responses, [{ at: 180_500, body: { requestId: "req-exit", ok: true } }], { delay: { from: 179_000, extra: 1_500 } });
    const request = new SlotRequest(dirs.requests, dirs.responses, clockWithArrival);
    await expect(request.place(exit)).resolves.toEqual({ status: "done" });
  });

  it("応答が最終読み取りでも見えなければ timeout", async () => {
    const dirs = await paths();
    const clockNoArrival = timedClock(dirs.responses, [], { delay: { from: 179_000, extra: 1_500 } });
    const request = new SlotRequest(dirs.requests, dirs.responses, clockNoArrival);
    await expect(request.place(exit)).resolves.toEqual({ status: "timeout" });
  });

  it("起床が遅れ、最後の待ちが 1.001 秒になっても、179.5 秒に置かれた応答は done、180 秒ちょうどに置かれた応答も done、無ければ timeout", async () => {
    const dirs = await paths();
    const early = new SlotRequest(dirs.requests, dirs.responses, timedClock(dirs.responses, [{ at: 179_500, body: { requestId: "req-exit", ok: true } }], { delay: { from: 179_000, extra: 1 } }));
    await expect(early.place(exit)).resolves.toEqual({ status: "done" });
    const onTime = new SlotRequest(dirs.requests, dirs.responses, timedClock(dirs.responses, [{ at: 180_000, body: { requestId: "req-hop", ok: true } }], { delay: { from: 179_000, extra: 1 } }));
    await expect(onTime.place(hop)).resolves.toEqual({ status: "done" });
    const none = new SlotRequest(dirs.requests, dirs.responses, timedClock(dirs.responses, [], { delay: { from: 179_000, extra: 1 } }));
    await expect(none.place({ ...exit, requestId: "req-none" })).resolves.toEqual({ status: "timeout" });
  });

  it("読み取りが期限ちょうど（180 秒）に始まり、読み取り完了が期限を過ぎても、見えた応答は done", async () => {
    const dirs = await paths();
    let now = 0;
    const request = new SlotRequest(dirs.requests, dirs.responses, {
      now: () => now,
      sleep: async (milliseconds) => { now += milliseconds; },
      readText: async (path) => {
        if (now === 180_000) {
          // 読み取りの途中で時間が 0.001 秒進み、応答はその読み取りで見える状態にある
          now = 180_001;
          await respond(dirs.responses, "req-exit", JSON.stringify({ requestId: "req-exit", ok: true }));
        }
        return readFile(path, "utf8");
      },
    });
    await expect(request.place(exit)).resolves.toEqual({ status: "done" });
  });

  it("読み取りが期限（180 秒）をまたぐ（179.9 秒に始まり 180.1 秒に終わる）で応答なしなら、読み直す。読み直しで見えれば done、なければ timeout", async () => {
    const dirs = await paths();
    // 待ちは 100 ms 刻み。179.9 秒に始まった読み取りは、読み終えたとき 180.1 秒になっている（応答はまだ無い）
    const runWith = async (placeOnRereadOf: boolean, requestId: string) => {
      let now = 0;
      let jumped = false;
      let readsAfterJump = 0;
      const events: string[] = [];
      const request = new SlotRequest(dirs.requests, dirs.responses, {
        now: () => now,
        sleep: async (milliseconds) => { events.push(`sleep:${milliseconds}`); now += milliseconds; },
        intervalMs: 100,
        readText: async (path) => {
          events.push(`read:${now}`);
          if (!jumped && now === 179_900) {
            jumped = true;
            now = 180_100;
          } else if (jumped) {
            readsAfterJump += 1;
            if (readsAfterJump === 1 && placeOnRereadOf) {
              await respond(dirs.responses, requestId, JSON.stringify({ requestId, ok: true }));
            }
          }
          return readFile(path, "utf8");
        },
      });
      return { request, readsAfterJump: () => readsAfterJump, events };
    };
    // 1 回目の読み取り（179.9 秒に始まり応答なし）の後、期限を越えているので、sleep を挟まずに 1 回だけ読み直す
    const withResponse = await runWith(true, "req-span-a");
    await expect(withResponse.request.place({ ...exit, requestId: "req-span-a" })).resolves.toEqual({ status: "done" });
    expect(withResponse.readsAfterJump()).toBe(1);
    const startIndex = withResponse.events.indexOf("read:179900");
    expect(startIndex).toBeGreaterThanOrEqual(0);
    expect(withResponse.events.slice(startIndex)).toEqual(["read:179900", "read:180100"]);

    const withoutResponse = await runWith(false, "req-span-b");
    await expect(withoutResponse.request.place({ ...exit, requestId: "req-span-b" })).resolves.toEqual({ status: "timeout" });
    expect(withoutResponse.readsAfterJump()).toBe(1);
    const missIndex = withoutResponse.events.indexOf("read:179900");
    expect(missIndex).toBeGreaterThanOrEqual(0);
    // 再読の前後で sleep が呼ばれない（sleep(0) を挟むと、この検査で検出される）
    expect(withoutResponse.events.slice(missIndex)).toEqual(["read:179900", "read:180100"]);
  });

  it.each([
    ["intervalMs が 0", { intervalMs: 0 }],
    ["intervalMs が負数", { intervalMs: -1 }],
    ["intervalMs が NaN", { intervalMs: Number.NaN }],
    ["intervalMs が Infinity", { intervalMs: Number.POSITIVE_INFINITY }],
    ["intervalMs が文字列", { intervalMs: "1000" }],
    ["timeoutMs が 0", { timeoutMs: 0 }],
    ["timeoutMs が負数", { timeoutMs: -180_000 }],
    ["timeoutMs が NaN", { timeoutMs: Number.NaN }],
    ["timeoutMs が Infinity", { timeoutMs: Number.POSITIVE_INFINITY }],
  ])("%s を生成時に拒否し、依頼を置かない", async (_label, options) => {
    const dirs = await paths();
    expect(() => new SlotRequest(dirs.requests, dirs.responses, options as unknown as { intervalMs?: number })).toThrow("の正の数で指定してください");
    expect(await readdir(dirs.requests).catch(() => [])).toEqual([]);
  });

  it("ちょうど期限の 180 秒に置かれた応答は、期限の時刻の読み取りで採用する", async () => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses, timedClock(dirs.responses, [{ at: 180_000, body: { requestId: "req-exit", ok: true } }]));
    await expect(request.place(exit)).resolves.toEqual({ status: "done" });
  });

  it("期限の前に読めた応答は、期限の内なので採用する", async () => {
    const dirs = await paths();
    let now = 0;
    const request = new SlotRequest(dirs.requests, dirs.responses, {
      now: () => now,
      sleep: async (milliseconds) => {
        now += milliseconds;
        if (now === 179_000) await respond(dirs.responses, "req-exit", JSON.stringify({ requestId: "req-exit", ok: true }));
      },
    });
    await expect(request.place(exit)).resolves.toEqual({ status: "done" });
  });

  it("ok:false で error が無い応答は、固定の既定の理由を付けて failed にする", async () => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses, clock(async (attempt) => {
      if (attempt === 1) await respond(dirs.responses, "req-exit", JSON.stringify({ requestId: "req-exit", ok: false }));
    }));
    const result = await request.place(exit);
    expect(result.status).toBe("failed");
    expect(result).toEqual({ status: "failed", error: expect.any(String) });
    expect((result as { error: string }).error.length).toBeGreaterThan(0);
  });

  it("不正な応答（JSON でない・別の requestId・ok が真偽値でない）は成功とみなさず、有効な応答が来るまで待つ", async () => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses, clock(async (attempt) => {
      if (attempt === 1) await respond(dirs.responses, "req-exit", "not a json");
      if (attempt === 2) await respond(dirs.responses, "req-exit", JSON.stringify({ requestId: "someone-else", ok: true }));
      if (attempt === 3) await respond(dirs.responses, "req-exit", JSON.stringify({ requestId: "req-exit", ok: "yes" }));
      if (attempt === 4) await respond(dirs.responses, "req-exit", JSON.stringify({ requestId: "req-exit", ok: true }));
    }));
    await expect(request.place(exit)).resolves.toEqual({ status: "done" });
  });
});

describe("SlotRequest の削除", () => {
  it("削除の依頼は action を remove にし、配置の項目（placement・restart）を含めずに置く", async () => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses, clock(async (attempt) => {
      if (attempt === 1) {
        expect(await readRequest(dirs.requests, "req-hop")).toEqual({ ...hop, action: "remove" });
        await respond(dirs.responses, "req-hop", JSON.stringify({ requestId: "req-hop", ok: true }));
      }
    }));
    await expect(request.remove(hop)).resolves.toEqual({ status: "done" });
  });

  it("削除の失敗は failed、応答なしは timeout として返す", async () => {
    const dirs = await paths();
    const failing = new SlotRequest(dirs.requests, dirs.responses, clock(async (attempt) => {
      if (attempt === 1) await respond(dirs.responses, "req-hop", JSON.stringify({ requestId: "req-hop", ok: false, error: "slot container could not be inspected" }));
    }));
    await expect(failing.remove(hop)).resolves.toEqual({ status: "failed", error: "slot container could not be inspected" });

    const silent = new SlotRequest(dirs.requests, dirs.responses, clock(async () => undefined));
    await expect(silent.remove({ ...hop, requestId: "req-silent" })).resolves.toEqual({ status: "timeout" });
  });
});

describe("SlotRequest の入力の検査", () => {
  it.each([
    ["../escape", "requestId の形式が不正です"],
    ["a/b", "requestId の形式が不正です"],
    ["x".repeat(129), "requestId の形式が不正です"],
  ])("危険または長すぎる requestId %s を拒否する", async (requestId) => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses);
    await expect(request.place({ ...exit, requestId })).rejects.toThrow("requestId の形式が不正です");
  });

  it.each([
    ["大文字を含む deviceId", { deviceId: "0A1B2C3D4E5" }],
    ["短い deviceId", { deviceId: "abc" }],
    ["ベンダーの名前に使えない provider", { provider: "../etc" }],
    ["マルチキャストの MAC", { mac: "03:00:00:00:00:01" }],
    ["形式の違う MAC", { mac: "02-00-00-00-00-01" }],
    ["未知の役割", { role: "standby" }],
  ])("%s を拒否し、依頼を置かない", async (_label, override) => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses);
    await expect(request.place({ ...exit, ...override } as unknown as PlaceSlotRequest)).rejects.toThrow();
    await expect(request.remove({ ...exit, ...override } as unknown as RemoveSlotRequest)).rejects.toThrow();
    expect(await readdir(dirs.requests).catch(() => [])).toEqual([]);
  });

  it.each([
    ["position が 0", { position: 0, length: 2 }],
    ["position が length を超える", { position: 3, length: 2 }],
    ["桁数の上限（9 桁）を超える", { position: 1, length: 1_000_000_000 }],
    ["position が整数でない", { position: 1.5, length: 2 }],
    ["余計な項目を含む", { position: 1, length: 2, extra: true }],
  ])("placement（%s）を拒否する", async (_label, placement) => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses);
    await expect(request.place({ ...hop, placement } as unknown as PlaceSlotRequest)).rejects.toThrow();
    expect(await readdir(dirs.requests).catch(() => [])).toEqual([]);
  });

  it("段数に上限を設けず、4097 段の依頼も置く（多段の拒否は常駐処理が行う）", async () => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses, timedClock(dirs.responses, [{ at: 1, body: { requestId: "req-many", ok: false, error: "multi-stage placement is not supported yet" } }]));
    const many: PlaceSlotRequest = { ...exit, requestId: "req-many", placement: { position: 4097, length: 4097 } };
    await expect(request.place(many)).resolves.toEqual({ status: "failed", error: "multi-stage placement is not supported yet" });
    expect(await readRequest(dirs.requests, "req-many")).toMatchObject({ action: "ensure", placement: { position: 4097, length: 4097 } });
  });

  it("requestId が placement という文字列の従来形式の依頼は、拒否せず置く", async () => {
    const dirs = await paths();
    const named: RemoveSlotRequest = { ...exit, requestId: "placement" };
    const request = new SlotRequest(dirs.requests, dirs.responses, timedClock(dirs.responses, [{ at: 1, body: { requestId: "placement", ok: true } }]));
    await expect(request.place(named)).resolves.toEqual({ status: "done" });
  });

  it("出口は最後の位置、入口は最後より前の位置だけを受け付ける（役割と位置の不一致を拒否）", async () => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses);
    await expect(request.place({ ...exit, placement: { position: 1, length: 2 } })).rejects.toThrow();
    await expect(request.place({ ...hop, placement: { position: 2, length: 2 } })).rejects.toThrow();
    expect(await readdir(dirs.requests).catch(() => [])).toEqual([]);
  });

  it("restart が真偽値でなければ拒否する", async () => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses);
    await expect(request.place({ ...hop, restart: "yes" } as unknown as PlaceSlotRequest)).rejects.toThrow();
    expect(await readdir(dirs.requests).catch(() => [])).toEqual([]);
  });

  it("利用者の入力に余計な項目があっても、依頼に入れず、常駐処理の形だけを置く", async () => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses, clock(async (attempt) => {
      if (attempt === 1) {
        const written = await readRequest(dirs.requests, "req-hop");
        expect(Object.keys(written).sort()).toEqual(["action", "deviceId", "mac", "provider", "requestId", "role"]);
        await respond(dirs.responses, "req-hop", JSON.stringify({ requestId: "req-hop", ok: true }));
      }
    }));
    await expect(request.place({ ...hop, chainId: "chain-1", dataPath: "/data" } as unknown as PlaceSlotRequest)).resolves.toEqual({ status: "done" });
  });

  it("同一 requestId の既存依頼を上書きせず拒否する", async () => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses, clock(async () => undefined));
    await expect(request.place({ ...exit, requestId: "duplicate" })).resolves.toEqual({ status: "timeout" });
    await expect(request.place({ ...exit, requestId: "duplicate" })).rejects.toThrow();
    expect(await readRequest(dirs.requests, "duplicate")).toEqual({ ...exit, requestId: "duplicate", action: "ensure" });
  });
});
