// 責務: 設定の「メンテナンス」タブの、設定の書き出し（1つのファイルへ保存）と読み込み（変更点の確認 → 反映）。
// 検査と変更点の作成は API が行う。ここではファイルの受け渡しと表示だけを行う。

import { useRef, useState, type ChangeEvent } from "react";
import { getV1SettingsBackup, postV1SettingsBackupCheck, putV1SettingsBackup } from "../../generated/api/default/default";
import type { PostV1SettingsBackupCheck200, PostV1SettingsBackupCheckBody } from "../../generated/api/endpoints.schemas";
import { describeApiError, describeThrownError } from "../../notifications/describe-api-error";

// 読み込むファイルの大きさの上限（API が受け取れる本文の上限と同じ 1 MiB）。
const MAX_FILE_BYTES = 1024 * 1024;

interface Pending {
  fileName: string;
  backup: PostV1SettingsBackupCheckBody;
  result: PostV1SettingsBackupCheck200;
}

interface Props {
  // 設定ダイアログに未保存の変更があるか。書き出すのは保存済みの設定のため、注記を出す。
  hasUnsavedChanges: boolean;
}

/** ブラウザのダウンロードとして、文字列をファイルに保存する。 */
function download(fileName: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  // 直後に無効化すると保存が始まらないブラウザがあるため、少し待つ。
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function SettingsBackupPanel({ hasUnsavedChanges }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<Pending>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function run(task: () => Promise<void>, fallback: string): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      await task();
    } catch (caughtError) {
      setError(describeThrownError(caughtError, fallback).summary);
    } finally {
      setBusy(false);
    }
  }

  function showApiError(status: number, data: unknown, fallback: string): void {
    const { summary, detail } = describeApiError(status, data, fallback);
    setError(detail ? `${summary}（${detail}）` : summary);
  }

  const handleExport = (): Promise<void> => run(async () => {
    const response = await getV1SettingsBackup();
    if (response.status !== 200) return showApiError(response.status, response.data, "設定の書き出しに失敗しました");
    download(`vpngateway-gui-settings-${response.data.exportedAt.slice(0, 10)}.json`, `${JSON.stringify(response.data, null, 2)}\n`);
  }, "設定の書き出しに失敗しました");

  const handleFile = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    // 同じファイルを選び直しても change が起きるようにする。
    event.target.value = "";
    if (!file) return;
    setPending(undefined);
    void run(async () => {
      let backup: PostV1SettingsBackupCheckBody;
      try {
        if (file.size > MAX_FILE_BYTES) throw new Error("too large");
        backup = JSON.parse(await file.text()) as PostV1SettingsBackupCheckBody;
      } catch {
        setError("設定のファイルとして読めませんでした。");
        return;
      }
      const response = await postV1SettingsBackupCheck(backup);
      if (response.status !== 200) return showApiError(response.status, response.data, "このファイルは読み込めません");
      setPending({ fileName: file.name, backup, result: response.data });
    }, "ファイルの確認に失敗しました");
  };

  const handleApply = (): Promise<void> => run(async () => {
    if (!pending) return;
    const response = await putV1SettingsBackup(pending.backup);
    if (response.status !== 200) return showApiError(response.status, response.data, "設定の読み込みに失敗しました");
    // 設定・テーマ・お気に入りは複数の部品が保持しているため、画面ごと読み直して揃える。
    window.location.reload();
  }, "設定の読み込みに失敗しました");

  return (
    <div className="settings-item settings-backup" role="group" aria-label="設定のバックアップ">
      <strong>設定のバックアップ</strong>
      <div className="maintenance-actions">
        <button type="button" disabled={busy} onClick={() => void handleExport()}>設定を書き出す</button>
        <button type="button" disabled={busy} onClick={() => inputRef.current?.click()}>設定を読み込む</button>
        <input ref={inputRef} type="file" accept=".json,application/json" hidden aria-label="設定のファイル" onChange={handleFile} />
      </div>
      <p className="hint">VPNのログイン情報・管理者アカウント・接続ログは含みません。</p>
      {hasUnsavedChanges ? <p className="restriction">保存していない変更は書き出されません。読み込むと失われます。</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {pending ? (
        <div role="status" className="settings-backup-review">
          <p>{pending.fileName}</p>
          {pending.result.changes.length === 0 ? <p className="hint">今の設定と同じため、変わる項目はありません。</p> : (
            <ul>
              {pending.result.changes.map((change) => <li key={change.label}><strong>{change.label}</strong>: {change.before} → {change.after}</li>)}
            </ul>
          )}
          {pending.result.skippedProviders.length > 0 ? <p className="restriction">このサーバで有効でないベンダーの分は読み込みません: {pending.result.skippedProviders.join("、")}</p> : null}
          <div className="maintenance-actions">
            {pending.result.changes.length > 0 ? <button type="button" disabled={busy} onClick={() => void handleApply()}>この内容を反映する</button> : null}
            <button type="button" disabled={busy} onClick={() => setPending(undefined)}>やめる</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
