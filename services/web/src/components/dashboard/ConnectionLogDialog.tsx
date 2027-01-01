// 責務: 接続・操作履歴（`GET /v1/connection/log`）をモーダルダイアログで新しい順に表示する。
// 履歴の書き込みはAPIサーバが行う。ここでは表示のみを行う。
// エラーはダイアログ内に表示する（モーダル表示中はダイアログ外のトーストが操作不能になるため）。

import { useCallback, useEffect, useState } from "react";
import { getV1ConnectionLog } from "../../generated/api/default/default";
import { useDialogOpen } from "../../hooks/useDialogOpen";
import { toLogRows, type LogRow } from "./connection-log-rows";
import { describeApiError, describeThrownError } from "../../notifications/describe-api-error";

interface Props {
  open: boolean;
  onClose: () => void;
}

export function ConnectionLogDialog({ open, onClose }: Props) {
  const dialogRef = useDialogOpen(open);
  const [entries, setEntries] = useState<LogRow[]>();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string>();

  const load = useCallback(async (): Promise<void> => {
    setIsLoading(true);
    setError(undefined);
    try {
      const response = await getV1ConnectionLog();
      if (response.status !== 200) {
        setError(describeApiError(response.status, response.data, "履歴の取得に失敗しました").summary);
        return;
      }
      // APIは記録順（古い順）で返すため、新しい順に並べ替えて表示する。
      setEntries(toLogRows(response.data).reverse());
    } catch (caughtError) {
      setError(describeThrownError(caughtError, "履歴の取得に失敗しました").summary);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  return (
    <dialog ref={dialogRef} className="log-dialog" onClose={onClose} aria-label="接続ログ">
      <h2>接続ログ</h2>
      {error ? <p role="alert">{error}</p> : null}
      {isLoading && !entries ? <p>読み込み中...</p> : null}
      {entries && entries.length === 0 ? <p>履歴はありません。</p> : null}
      {entries && entries.length > 0 ? (
        <div className="log-scroll">
          <table className="log-table">
            <thead>
              <tr>
                <th scope="col">日時</th>
                <th scope="col">きっかけ</th>
                <th scope="col">操作</th>
                <th scope="col">対象</th>
                <th scope="col">結果</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((row, index) => (
                <tr key={`${row.timestamp}-${index}`}>
                  <td>{new Date(row.timestamp).toLocaleString("ja-JP")}</td>
                  <td>{row.trigger}</td>
                  <td>{row.action}</td>
                  <td>{row.target}</td>
                  <td className={row.ok ? "log-ok" : "log-ng"}>{row.result}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <div className="dialog-actions">
        <button type="button" disabled={isLoading} onClick={() => void load()}>
          再読み込み
        </button>
        <button type="button" onClick={onClose}>
          閉じる
        </button>
      </div>
    </dialog>
  );
}
