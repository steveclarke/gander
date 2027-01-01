import { reactive } from "vue";
import { panels, RAIL_WIDTH, viewsOn, widthOf, type Side, type ViewId } from "./panels.js";

/**
 * Dragging a view by its icon or its title.
 *
 * Pointer events rather than HTML drag and drop: the drag then shows its own label and its
 * own landing place, and Escape puts everything back.
 */
export const drag = reactive({
  id: null as ViewId | null,
  x: 0,
  y: 0,
  /** Where letting go would put it. Null means nothing would change. */
  side: null as Side | null,
  index: null as number | null,
});

/** How near an edge the pointer must be before that side offers itself. */
function reach(side: Side): number {
  const open = panels.docked[side] !== null || panels.floating[side] !== null;
  return RAIL_WIDTH + (open ? widthOf(side) : Math.round(window.innerWidth * 0.2));
}

function aim(id: ViewId, x: number, y: number): void {
  drag.x = x; drag.y = y;
  const side: Side | null = x <= reach("left") ? "left" : x >= window.innerWidth - reach("right") ? "right" : null;
  drag.side = side; drag.index = null;
  if (side === null) return;
  const rail = document.querySelector<HTMLElement>(`.rail[data-side="${side}"]`);
  const bounds = rail?.getBoundingClientRect();
  if (bounds && x >= bounds.left - 4 && x <= bounds.right + 4) {
    const icons = [...rail!.querySelectorAll<HTMLElement>("[data-view]")].filter(icon => icon.dataset.view !== id);
    const at = icons.findIndex(icon => { const box = icon.getBoundingClientRect(); return y < box.top + box.height / 2; });
    drag.index = at === -1 ? icons.length : at;
  }
  if (side === panels.side[id] && drag.index === null) drag.side = null;
}

export function beginDrag(event: PointerEvent, id: ViewId, drop: (side: Side, index: number | null) => void): void {
  if (event.button !== 0) return;
  const from = { x: event.clientX, y: event.clientY };
  let moved = false;
  const move = (e: PointerEvent): void => {
    if (!moved && Math.hypot(e.clientX - from.x, e.clientY - from.y) < 6) return;
    if (!moved) { moved = true; drag.id = id; document.documentElement.classList.add("dragging-view"); }
    aim(id, e.clientX, e.clientY);
  };
  const stop = (): void => {
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", stop, true);
    window.removeEventListener("blur", stop);
    window.removeEventListener("keydown", key, true);
    document.documentElement.classList.remove("dragging-view");
    drag.id = null; drag.side = null; drag.index = null;
  };
  const up = (e: PointerEvent): void => {
    if (!moved) { stop(); return; }
    aim(id, e.clientX, e.clientY);
    const { side, index } = drag;
    // The click that ends a drag is not a click on the icon.
    window.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", swallow, true), 0);
    stop();
    if (side !== null && !(side === panels.side[id] && index !== null && viewsOn(side).indexOf(id) === index)) drop(side, index);
  };
  const swallow = (e: MouseEvent): void => { e.stopPropagation(); e.preventDefault(); };
  const key = (e: KeyboardEvent): void => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); stop(); } };
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", stop, true);
  window.addEventListener("blur", stop);
  window.addEventListener("keydown", key, true);
}
