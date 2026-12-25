// 責務: 指で右へ払う操作（右スワイプ）を見分け、1 つ前の画面へ戻す。

import { useRef, type PointerEvent } from "react";

// 戻ると見なす横の動き（px）。
const THRESHOLD_PX = 50;
// 横の動きを別の用途で使う部品と、画面の上に重ねて開くダイアログでは、戻る操作にしない。
const IGNORED = "input:not([type=radio]), textarea, dialog, .hscroll";

/**
 * 目的: 囲んだ範囲のどこでも、右スワイプで戻れるようにする。
 * 入力: onBack(戻る処理。戻る先が無ければ undefined)。
 * 出力: 範囲の要素に渡す属性。縦のスクロールは妨げない（styles.css の .swipe-back で、横の動きだけを受け取る）。
 * 範囲が入れ子のときは、戻る先のある内側だけが戻る（1 回の操作で 2 画面戻らない）。
 */
export function useSwipeBack(onBack: (() => void) | undefined) {
  const start = useRef<{ id: number; x: number; y: number }>();
  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      const usable = event.pointerType !== "mouse" && event.isPrimary && !(event.target as Element).closest(IGNORED);
      start.current = usable ? { id: event.pointerId, x: event.clientX, y: event.clientY } : undefined;
    },
    onPointerUp: (event: PointerEvent<HTMLElement>) => {
      const from = start.current;
      start.current = undefined;
      if (!onBack || from?.id !== event.pointerId) return;
      const x = event.clientX - from.x;
      if (x < THRESHOLD_PX || x < Math.abs(event.clientY - from.y) * 2) return;
      event.stopPropagation();
      onBack();
    },
    onPointerCancel: () => {
      start.current = undefined;
    },
  };
}
