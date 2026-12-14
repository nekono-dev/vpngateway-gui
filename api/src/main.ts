// 責務: API サーバの起動時初期化と定期的な Gateway 設定再通知を開始する。起動時は、出口の段コンテナの準備、保存した経路の引き継ぎ、経路の監視の開始の順番で行う。

import { getProviders } from "./providers/provider-registry.js";
import { notifyCurrentSettings, notifyStartupSettings } from "./settings/settings-notification-queue.js";
import { startApiServer } from "./server.js";
import { createProductionDeviceService } from "./multihop/device-service.js";
import { createProductionChainMonitor, createProductionChainService } from "./multihop/chain-wiring.js";

async function main(): Promise<void> {
  const providers = getProviders();
  const app = await startApiServer();
  app.log.info({ providers: providers.map((provider) => provider.id) }, "enabled VPN providers loaded");

  // 起動時の順番: 出口の段コンテナを準備し、保存した経路を引き継いでから、監視を始める。
  // 監視は準備と引き継ぎの後に始める（準備の前に段を見ると、接続中の経路を切断として書き換えるため）。
  void (async () => {
    try {
      const results = await createProductionDeviceService().prepareExits();
      for (const result of results) {
        if (result.status === "host_not_prepared") app.log.warn({ provider: result.provider, guidance: result.guidance }, "exit device is not prepared");
      }
    } catch (error: unknown) {
      app.log.warn({ error }, "failed to prepare exit devices");
    }
    try {
      await createProductionChainService().resume();
    } catch (error: unknown) {
      app.log.warn({ error }, "failed to resume the saved route at startup");
    }
    createProductionChainMonitor().start();
  })();

  void notifyStartupSettings((error) => {
    app.log.warn({ error }, "failed to push current settings to proxy at startup");
  });

  const resyncIntervalMs = Number(process.env.SETTINGS_RESYNC_INTERVAL_MS ?? 10_000);
  setInterval(() => {
    notifyCurrentSettings().catch(() => {
      // 再起動中の一時的な失敗は次の周期に再試行する。
    });
  }, resyncIntervalMs).unref();
}

void main().catch((error: unknown) => {
  console.error("failed to start API server", error);
  process.exitCode = 1;
});
