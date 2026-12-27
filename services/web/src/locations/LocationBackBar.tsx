import type { ReactNode } from "react";
import { getLocationBackLabel, type LocationBrowserScreen } from "./location-browser-state";

interface Props {
  screen: LocationBrowserScreen;
  parentName?: string;
  onBack: () => void;
  children?: ReactNode;
}

/** 一覧上部の戻る操作とタブを、同じ左詰めの行に表示する。 */
export function LocationBackBar({ screen, parentName, onBack, children }: Props) {
  const label = getLocationBackLabel(screen, parentName);
  return (
    <div className="location-back-bar">
      {label ? (
        <button type="button" onClick={onBack}>
          {label}
        </button>
      ) : null}
      {children}
    </div>
  );
}
