// 責務: DNS中継の問い合わせ処理（relay.ts）の単体テスト。上流転送は差し替え、照合・登録・障害時の挙動を検証する。

import { describe, expect, it, vi } from "vitest";
import { parseAnswer } from "./dns-message.js";
import { DnsRelay, type BypassAddress, type DnsRelayConfig } from "./relay.js";
import { buildAnswer, buildQuery } from "./test-helpers.js";

const CONFIG: DnsRelayConfig = {
  excludedDomains: ["example.com", "*.example.org"],
  upstreamUrl: "https://dns.home.example/dns-query",
  upstreamCaPem: "",
  failureMode: "failClosed",
  fallbackServers: [],
  clientNameServers: [],
};

function createRelay(
  overrides: {
    doh?: ReturnType<typeof vi.fn>;
    plain?: ReturnType<typeof vi.fn>;
    config?: Partial<DnsRelayConfig>;
    interceptQuery?: (name: string, clientIp: string) => boolean;
  } = {},
) {
  const registered: BypassAddress[][] = [];
  const events: string[] = [];
  const doh = overrides.doh ?? vi.fn(async (_url, _ca, query: Buffer) => buildAnswer("example.com", [{ address: "192.0.2.1", ttl: 60 }], 0, query.readUInt16BE(0)));
  const plain = overrides.plain ?? vi.fn(async (_servers, query: Buffer) => buildAnswer("example.com", [{ address: "198.51.100.1", ttl: 30 }], 0, query.readUInt16BE(0)));
  const relay = new DnsRelay({
    registerBypass: (addresses) => {
      registered.push([...addresses]);
    },
    onUpstreamStateChange: (state) => events.push(state),
    onFallback: () => events.push("fallback"),
    interceptQuery: overrides.interceptQuery,
    doh: doh as never,
    plain: plain as never,
  });
  relay.updateConfig({ ...CONFIG, ...overrides.config });
  return { relay, registered, events, doh, plain };
}

describe("DnsRelay", () => {
  it("迂回対象のドメインは、上流の応答のAレコードを登録してから応答を返す", async () => {
    const { relay, registered } = createRelay();
    const response = await relay.handle(buildQuery("example.com"), "192.168.3.25");
    expect(parseAnswer(response!)?.aRecords).toEqual([{ address: "192.0.2.1", ttl: 60 }]);
    expect(registered).toEqual([[{ address: "192.0.2.1", ttl: 60 }]]);
  });

  it("登録（nftのsetへの反映）が終わってから応答を返す（応答を受け取ったクライアントの最初のパケットから迂回するため）", async () => {
    const order: string[] = [];
    const { relay } = createRelay();
    (relay as unknown as { deps: { registerBypass: () => Promise<void> } }).deps.registerBypass = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("registered");
    };
    await relay.handle(buildQuery("example.com"), "192.168.3.25");
    order.push("responded");
    expect(order).toEqual(["registered", "responded"]);
  });

  it("登録が失敗しても、名前解決の応答は返す", async () => {
    const { relay } = createRelay();
    (relay as unknown as { deps: { registerBypass: () => Promise<void> } }).deps.registerBypass = async () => {
      throw new Error("nft failed");
    };
    const response = await relay.handle(buildQuery("example.com"), "192.168.3.25");
    expect(parseAnswer(response!)?.aRecords).toHaveLength(1);
  });

  it("対象外のドメイン（サブドメイン含む）は登録しない", async () => {
    const { relay, registered } = createRelay();
    await relay.handle(buildQuery("www.example.com"), "192.168.3.25");
    await relay.handle(buildQuery("example.org"), "192.168.3.25");
    expect(registered).toEqual([]);
  });

  it("ワイルドカードに一致するサブドメインは登録する", async () => {
    const { relay, registered } = createRelay();
    await relay.handle(buildQuery("a.example.org"), "192.168.3.25");
    expect(registered).toHaveLength(1);
  });

  it("NOERRORでない応答（NXDOMAINやフィルタのブロック応答）は登録しない", async () => {
    const doh = vi.fn(async (_u, _c, query: Buffer) => buildAnswer("example.com", [], 3, query.readUInt16BE(0)));
    const { relay, registered } = createRelay({ doh });
    const response = await relay.handle(buildQuery("example.com"), "192.168.3.25");
    expect(parseAnswer(response!)?.rcode).toBe(3);
    expect(registered).toEqual([]);
  });

  it("クライアント名の取得先が未設定なら逆引きせず、IPベースのClientIDを渡す", async () => {
    const { relay, doh, plain } = createRelay();
    await relay.handle(buildQuery("example.com"), "192.168.3.121");
    expect(doh.mock.calls[0][3]).toBe("192-168-3-121");
    expect(plain).not.toHaveBeenCalled();
  });

  it("クライアント名の取得先が設定されていれば、逆引き（PTR）でDHCPが配る名前を得て、それをClientIDにする", async () => {
    const plain = vi.fn(async (_servers: readonly string[], query: Buffer) => {
      // PTR応答: 質問（PTR）と、`Macmini.lan`を指すPTRレコード1件
      const name = Buffer.from([7, ...Buffer.from("Macmini"), 3, ...Buffer.from("lan"), 0]);
      const header = Buffer.from(query.subarray(0, 12));
      header.writeUInt16BE(0x8180, 2);
      header.writeUInt16BE(1, 6);
      const question = query.subarray(12);
      const rr = Buffer.concat([Buffer.from([0xc0, 0x0c, 0, 12, 0, 1, 0, 0, 0, 60]), Buffer.from([0, name.length]), name]);
      return Buffer.concat([header, question, rr]);
    });
    const { relay, doh } = createRelay({ plain, config: { clientNameServers: ["192.168.3.254"] } });
    await relay.handle(buildQuery("example.com"), "192.168.3.121");
    expect(plain.mock.calls[0][0]).toEqual(["192.168.3.254"]);
    expect(doh.mock.calls[0][3]).toBe("macmini-lan");
  });

  it("逆引きで名前が得られない（NXDOMAIN）クライアントは、IPベースのClientIDにする", async () => {
    const plain = vi.fn(async (_servers: readonly string[], query: Buffer) => {
      const response = Buffer.from(query);
      response.writeUInt16BE(0x8183, 2);
      return response;
    });
    const { relay, doh } = createRelay({ plain, config: { clientNameServers: ["192.168.3.254"] } });
    await relay.handle(buildQuery("example.com"), "192.168.3.58");
    expect(doh.mock.calls[0][3]).toBe("192-168-3-58");
  });

  it("上流へ、クライアントのIPから作ったClientIDを渡す", async () => {
    const { relay, doh } = createRelay();
    await relay.handle(buildQuery("example.com"), "192.168.3.25");
    expect(doh.mock.calls[0][3]).toBe("192-168-3-25");
    await relay.handle(buildQuery("example.com"), "127.0.0.1");
    expect(doh.mock.calls[1][3]).toBe("explicit-proxy");
  });

  it("フェイルクローズ: 上流が失敗したらSERVFAILを返し、登録しない", async () => {
    const doh = vi.fn(async () => {
      throw new Error("down");
    });
    const { relay, registered, events } = createRelay({ doh });
    const response = await relay.handle(buildQuery("example.com"), "192.168.3.25");
    expect(parseAnswer(response!)?.rcode).toBe(2);
    expect(registered).toEqual([]);
    expect(events).toEqual(["failing"]);
    expect(relay.getUpstreamState()).toBe("failing");
  });

  it("フォールバック: 上流が失敗したら設定した公開DNSの応答を返し、迂回対象なら登録する", async () => {
    const doh = vi.fn(async () => {
      throw new Error("down");
    });
    const { relay, registered, events, plain } = createRelay({
      doh,
      config: { failureMode: "fallback", fallbackServers: ["1.1.1.1"] },
    });
    const response = await relay.handle(buildQuery("example.com"), "192.168.3.25");
    expect(parseAnswer(response!)?.aRecords[0].address).toBe("198.51.100.1");
    expect(plain.mock.calls[0][0]).toEqual(["1.1.1.1"]);
    expect(registered).toHaveLength(1);
    expect(events).toContain("fallback");
  });

  it("上流の状態は変化したときだけ通知し、復旧も通知する", async () => {
    let fail = true;
    const doh = vi.fn(async (_u, _c, query: Buffer) => {
      if (fail) throw new Error("down");
      return buildAnswer("example.com", [], 0, query.readUInt16BE(0));
    });
    const { relay, events } = createRelay({ doh });
    await relay.handle(buildQuery("example.com"), "192.168.3.25");
    await relay.handle(buildQuery("example.com"), "192.168.3.25");
    fail = false;
    await relay.handle(buildQuery("example.com"), "192.168.3.25");
    expect(events).toEqual(["failing", "ok"]);
  });

  it("上流URLが未設定なら、フォールバック先を通常の上流として使う", async () => {
    const { relay, doh, plain } = createRelay({ config: { upstreamUrl: "", fallbackServers: ["9.9.9.9"] } });
    await relay.handle(buildQuery("example.com"), "192.168.3.25");
    expect(doh).not.toHaveBeenCalled();
    expect(plain).toHaveBeenCalled();
  });

  it("形式が不正なクエリには応答しない", async () => {
    const { relay } = createRelay();
    expect(await relay.handle(Buffer.alloc(3), "192.168.3.25")).toBeUndefined();
  });

  it("横取りした（検証用の名前の）問い合わせは、上流へ転送せずNXDOMAINで応答する。それ以外は通常どおり転送する", async () => {
    const seen: string[] = [];
    const { relay, doh } = createRelay({
      interceptQuery: (name, clientIp) => {
        seen.push(`${name}@${clientIp}`);
        return name === "vpngw-abcd1234.example.com";
      },
    });
    const intercepted = parseAnswer((await relay.handle(buildQuery("vpngw-abcd1234.example.com"), "192.168.3.20")) as Buffer);
    expect(intercepted?.rcode).toBe(3);
    expect(doh).not.toHaveBeenCalled();
    await relay.handle(buildQuery("example.com"), "192.168.3.20");
    expect(doh).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(["vpngw-abcd1234.example.com@192.168.3.20", "example.com@192.168.3.20"]);
  });
});

// 経路の扱い（setRoute）ごとの、問い合わせの送信元と応答。送信元は上流の呼び出しの第5引数（平文）・第6引数（DoH）で渡す。
describe("DnsRelay の経路の扱い（送信元と遮断）", () => {
  const EXIT_SOURCE = "10.212.0.1";
  const FAILING_DOH = vi.fn(async () => {
    throw new Error("upstream down");
  });

  it("通す: 出口の網のホスト側アドレスを送信元にして上流へ問い合わせ、その応答を返す", async () => {
    const { relay, doh, plain } = createRelay();
    relay.setRoute({ traffic: "open", sourceAddress: EXIT_SOURCE });
    const response = await relay.handle(buildQuery("example.com"), "192.168.3.25");
    expect(parseAnswer(response!)?.rcode).toBe(0);
    expect(doh.mock.calls[0]?.[5]).toBe(EXIT_SOURCE);
    expect(plain).not.toHaveBeenCalled();
  });

  it("通す: 障害時のフォールバック先への問い合わせも、同じ送信元を使う", async () => {
    const { relay, plain } = createRelay({ doh: FAILING_DOH, config: { failureMode: "fallback", fallbackServers: ["198.51.100.53"] } });
    relay.setRoute({ traffic: "open", sourceAddress: EXIT_SOURCE });
    const response = await relay.handle(buildQuery("example.com"), "192.168.3.25");
    expect(parseAnswer(response!)?.rcode).toBe(0);
    expect(plain.mock.calls[0]?.[4]).toBe(EXIT_SOURCE);
  });

  it("通す: 出口のアドレスが読めないときは、上流へ問い合わせずに失敗を返す（フェイルクローズ）", async () => {
    const { relay, doh, plain } = createRelay();
    relay.setRoute({ traffic: "open" });
    const response = await relay.handle(buildQuery("example.com"), "192.168.3.25");
    expect(parseAnswer(response!)?.rcode).toBe(2);
    expect(doh).not.toHaveBeenCalled();
    expect(plain).not.toHaveBeenCalled();
  });

  it("遮断: 上流へ問い合わせず、SERVFAILを返し、迂回の登録もしない", async () => {
    const { relay, doh, plain, registered } = createRelay();
    relay.setRoute({ traffic: "blocked", sourceAddress: EXIT_SOURCE });
    const response = await relay.handle(buildQuery("example.com"), "192.168.3.25");
    expect(parseAnswer(response!)?.rcode).toBe(2);
    expect(doh).not.toHaveBeenCalled();
    expect(plain).not.toHaveBeenCalled();
    expect(registered).toEqual([]);
  });

  it("遮断: クライアント名の逆引き（PTR）も行わない", async () => {
    const { relay, plain } = createRelay({ config: { clientNameServers: ["192.168.3.1"] } });
    relay.setRoute({ traffic: "blocked", sourceAddress: EXIT_SOURCE });
    await relay.handle(buildQuery("example.com"), "192.168.3.25");
    expect(plain).not.toHaveBeenCalled();
  });

  it("設定に従う: 送信元を指定せず、今までどおり上流へ問い合わせる", async () => {
    const { relay, doh } = createRelay();
    relay.setRoute({ traffic: "off" });
    const response = await relay.handle(buildQuery("example.com"), "192.168.3.25");
    expect(parseAnswer(response!)?.rcode).toBe(0);
    expect(doh.mock.calls[0]?.[5]).toBeUndefined();
  });
});
