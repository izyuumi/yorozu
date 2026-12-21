import type { DragEvent, PointerEvent as ReactPointerEvent } from "react";

export const DRAG_THRESHOLD = 4;

export const pastDragThreshold = (from: { x: number; y: number }, to: { x: number; y: number }) =>
  Math.hypot(to.x - from.x, to.y - from.y) >= DRAG_THRESHOLD;

export function nativeDrag(start: () => void) {
  return {
    draggable: false,
    onDragStart: (event: DragEvent) => event.preventDefault(),
    onPointerDown: (event: ReactPointerEvent) => {
      if (event.button !== 0 || event.pointerType === "touch") return;
      const from = { x: event.clientX, y: event.clientY };
      const { pointerId } = event;
      const target = event.currentTarget;
      const view = target.ownerDocument.defaultView;
      if (!view) return;
      const stop = () => {
        view.removeEventListener("pointermove", move);
        view.removeEventListener("pointerup", release);
        view.removeEventListener("pointercancel", release);
        view.removeEventListener("blur", stop);
      };
      const release = (next: PointerEvent) => { if (next.pointerId === pointerId) stop(); };
      const suppressClick = () => {
        const clear = () => {
          target.removeEventListener("click", swallow, true);
          view.removeEventListener("pointerdown", clear, true);
          view.removeEventListener("keydown", clear, true);
        };
        const swallow = (click: Event) => { clear(); click.preventDefault(); click.stopPropagation(); };
        target.addEventListener("click", swallow, true);
        view.addEventListener("pointerdown", clear, true);
        view.addEventListener("keydown", clear, true);
      };
      const move = (next: PointerEvent) => {
        if (next.pointerId !== pointerId) return;
        if ((next.buttons & 1) === 0) { stop(); return; }
        if (!pastDragThreshold(from, { x: next.clientX, y: next.clientY })) return;
        stop();
        suppressClick();
        start();
      };
      view.addEventListener("pointermove", move);
      view.addEventListener("pointerup", release);
      view.addEventListener("pointercancel", release);
      view.addEventListener("blur", stop);
    },
  };
}
