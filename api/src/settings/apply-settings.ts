// 責務: ユーザ向け設定の更新を、検証・プロキシへの通知・保存の順序を守って反映する。
// 設定の保存（PUT /v1/connection/config）と設定の読み込み（PUT /v1/settings-backup）が共有する。

import { notifySettings } from "../proxy-client/proxy-client.js";
import type { UserSettings, UserSettingsPatch } from "../schemas/settings.js";
import { settingsNotificationQueue } from "./settings-notification-queue.js";
import { getSettings, prepareSettingsUpdate, saveSettings, toGatewaySettings } from "./settings-store.js";

const QUEUE_WAIT_TIMEOUT_MS = 5000;

export class SettingsProxyApplyError extends Error {
  constructor(readonly code: "kill_switch_not_applied" | "gateway_setting_not_applied") {
    super(code);
  }
}

function isGuardEnabled(settings: UserSettings): boolean {
  return settings.killSwitch && settings.transparentGatewayEnabled;
}

/**
 * 目的: 設定の部分更新を検証し、プロキシへ通知して保存する。
 * 入力: patch(更新する項目), onNotifyFailure(保存後の通知だけが失敗したときの記録。更新自体は成功として扱う)。
 * 出力: 更新後の設定全体。
 * 失敗時の方針: 値の不正は SettingsValidationError、ガードの反映の失敗は SettingsProxyApplyError、
 *              順番待ちの時間切れは SettingsQueueWaitTimeoutError を投げる（いずれも保存しない）。
 */
export async function applySettingsPatch(patch: UserSettingsPatch, onNotifyFailure: (error: unknown) => void): Promise<UserSettings> {
  return settingsNotificationQueue.runProjected(
    async () => {
      // 先行 PUT の保存を反映した最新値から候補を作り、同じキュー区間で通知と保存を確定する。
      const current = getSettings();
      const next = prepareSettingsUpdate(patch);
      const effectiveGuardChanged = isGuardEnabled(current) !== isGuardEnabled(next);

      if (effectiveGuardChanged) {
        try {
          const result = await notifySettings(toGatewaySettings(next));
          if (result.succeeded === false) throw new Error("proxy did not apply settings");
        } catch {
          throw new SettingsProxyApplyError(current.killSwitch !== next.killSwitch ? "kill_switch_not_applied" : "gateway_setting_not_applied");
        }
        saveSettings(next);
        return next;
      }

      // ガード有効値が変わらない PUT は、既存契約どおり先に保存してから通知する。
      saveSettings(next);
      try {
        await notifySettings(toGatewaySettings(next));
      } catch (error) {
        onNotifyFailure(error);
      }
      return next;
    },
    (settings) => ({ ...settings, ...patch }),
    getSettings,
    isGuardEnabled,
    Object.hasOwn(patch, "killSwitch") || Object.hasOwn(patch, "transparentGatewayEnabled"),
    QUEUE_WAIT_TIMEOUT_MS,
    (before, after) => before.killSwitch !== after.killSwitch ? "kill_switch_not_applied" : "gateway_setting_not_applied",
  );
}
