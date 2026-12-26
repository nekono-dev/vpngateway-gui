import type { GetV1ConnectionLocationsCityIdServers200Item } from "../../generated/api/endpoints.schemas";
import type { ErrorContent } from "../../notifications/describe-api-error";
import { ListLoading } from "./ListLoading";
import { toServerLocationId } from "../../locations/server-location-id";

interface Props {
  servers: GetV1ConnectionLocationsCityIdServers200Item[];
  isLoading: boolean;
  error?: ErrorContent;
  disabled: boolean;
  // サーバを選んだとき（接続先として選ぶ。接続は［接続］で行う）。接続先ID（srv-…）を渡す。
  onSelect: (locationId: string) => void;
  onToggleFavorite: (serverName: string, favorite: boolean) => void;
  selectedId?: string;
}

/** Score順のサーバ行を表示し、選択とお気に入り操作を親へ渡す。 */
export function ServerList({ servers, isLoading, error, disabled, onSelect, onToggleFavorite, selectedId }: Props) {
  const orderedServers = [...servers].sort((left, right) => left.score - right.score || left.name.localeCompare(right.name));

  if (error) {
    return (
      <div role="alert" className="location-error">
        <strong>{error.summary}</strong>
        {error.detail ? <details><summary>詳細</summary><pre>{error.detail}</pre></details> : null}
      </div>
    );
  }

  return (
    <div className="location-list">
      <div className="location-scroll">
        {isLoading ? <ListLoading label="サーバを取得中..." /> : servers.length === 0 ? <p className="hint">サーバがありません。</p> : null}
        <ul aria-label="サーバ" className="location-items">
          {orderedServers.map((server) => (
            <li key={server.name} className="location-item">
              <label className="location-row">
                <input
                  type="radio"
                  name="server"
                  className="visually-hidden"
                  disabled={disabled}
                  checked={selectedId === toServerLocationId(server.name)}
                  onChange={() => onSelect(toServerLocationId(server.name))}
                />
                <span className="location-name">
                  <span className="location-title">
                    <strong>{server.name}</strong>
                    {server.connected ? <span className="badge badge-ok">接続済み</span> : null}
                  </span>
                </span>
                <span>{server.tier === "free" ? "無料" : "有料"}</span>
                <span>{server.load}%</span>
                <span>{server.score}</span>
              </label>
              <button
                type="button"
                className="star"
                aria-pressed={server.favorite}
                aria-label={server.favorite ? `${server.name}のお気に入りを解除` : `${server.name}をお気に入りに追加`}
                onClick={() => onToggleFavorite(server.name, !server.favorite)}
              >
                {server.favorite ? "★" : "☆"}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
