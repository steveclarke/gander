import { reactive, ref, watch } from "vue";
import { clamp } from "./layout.js";

/**
 * Where each view sits, and whether it stays.
 *
 * Two side bars, one view at a time in each, as in VS Code. A view belongs to a side and
 * keeps its place there until the person moves it. As in JetBrains, each view is either
 * kept open beside the code, or shown over it only while it is in use.
 */
export const VIEW_IDS = ["pulls", "review", "explorer", "changes"] as const;
export type ViewId = (typeof VIEW_IDS)[number];
export type Side = "left" | "right";
export type WorkbenchMode = "explorer" | "changes" | "pulls" | "settings";
export type SettingsCategory = "workbench" | "editor" | "connection";

export const VIEW_LABEL: Record<ViewId, string> = {
  pulls: "Pull Requests", review: "Review Files", explorer: "Explorer", changes: "Current Diff",
};

interface Saved {
  order: ViewId[];
  side: Record<ViewId, Side>;
  keep: Record<ViewId, boolean>;
  docked: Record<Side, ViewId | null>;
  last: Record<Side, ViewId | null>;
  /** Null follows the window until a person drags the edge. */
  width: Record<Side, number | null>;
}

const KEY = "gander.panels";
export const MIN_WIDTH = 240;
export const RAIL_WIDTH = 48;

const defaults = (): Saved => ({
  order: [...VIEW_IDS],
  side: { pulls: "left", review: "left", explorer: "left", changes: "left" },
  keep: { pulls: true, review: true, explorer: true, changes: true },
  docked: { left: "pulls", right: null },
  last: { left: "pulls", right: null },
  width: { left: null, right: null },
});

function load(): Saved {
  const fresh = defaults();
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null") as Saved | null;
    if (!saved || saved.order.length !== VIEW_IDS.length || !VIEW_IDS.every(id => saved.order.includes(id) && saved.side[id] && typeof saved.keep[id] === "boolean")) return fresh;
    return { ...fresh, ...saved };
  } catch { return fresh; }
}

export const panels = reactive({ ...load(), floating: { left: null, right: null } as Record<Side, ViewId | null> });
watch(panels, () => {
  const { floating: _floating, ...saved } = panels;
  localStorage.setItem(KEY, JSON.stringify(saved));
}, { deep: true, flush: "sync" });

export const other = (side: Side): Side => side === "left" ? "right" : "left";
export const viewsOn = (side: Side): ViewId[] => panels.order.filter(id => panels.side[id] === side);
export const isFloating = (id: ViewId): boolean => panels.floating[panels.side[id]] === id;
export const isDocked = (id: ViewId): boolean => panels.docked[panels.side[id]] === id;
/** On screen now, whichever way it got there. */
export const isVisible = (id: ViewId): boolean => {
  const side = panels.side[id];
  return panels.floating[side] === id || (panels.docked[side] === id);
};
export const isOnTop = (id: ViewId): boolean => {
  const side = panels.side[id];
  return (panels.floating[side] ?? panels.docked[side]) === id;
};

export function show(id: ViewId): void {
  const side = panels.side[id];
  if (panels.keep[id]) {
    panels.docked[side] = id;
    panels.floating[side] = null;
  } else {
    if (panels.docked[side] === id) panels.docked[side] = null;
    panels.floating[side] = id;
  }
  panels.last[side] = id;
}

export function hide(id: ViewId): void {
  const side = panels.side[id];
  if (panels.floating[side] === id) panels.floating[side] = null;
  else if (panels.docked[side] === id) panels.docked[side] = null;
}

/** Puts away whatever is only shown while in use, except the view named. */
export function dismissFloating(except: ViewId | null = null): boolean {
  let closed = false;
  for (const side of ["left", "right"] as const) {
    if (panels.floating[side] === null || panels.floating[side] === except) continue;
    panels.floating[side] = null;
    closed = true;
  }
  return closed;
}

export function toggleSide(side: Side, fallback: ViewId | null): void {
  if (panels.floating[side] !== null) { panels.floating[side] = null; return; }
  if (panels.docked[side] !== null) { panels.last[side] = panels.docked[side]; panels.docked[side] = null; return; }
  const last = panels.last[side];
  const id = last !== null && panels.side[last] === side ? last : fallback;
  if (id !== null) show(id);
}

/** Moves a view, opens it where it landed, and leaves the side it came from useful. */
export function moveView(id: ViewId, to: Side, index: number | null, successor: (side: Side) => ViewId | null): void {
  const from = panels.side[id];
  if (from !== to) {
    if (panels.floating[from] === id) panels.floating[from] = null;
    const wasDocked = panels.docked[from] === id;
    panels.side[id] = to;
    if (wasDocked) panels.docked[from] = successor(from);
    if (panels.last[from] === id) panels.last[from] = panels.docked[from];
  }
  if (index !== null) place(id, to, index);
  if (from !== to) show(id);
}

function place(id: ViewId, side: Side, index: number): void {
  const mates = panels.order.filter(item => item !== id && panels.side[item] === side);
  const before = mates[index] ?? null;
  const rest = panels.order.filter(item => item !== id);
  rest.splice(before === null ? rest.length : rest.indexOf(before), 0, id);
  panels.order = rest;
}

export function nudge(id: ViewId, offset: -1 | 1): void {
  const mates = viewsOn(panels.side[id]);
  const to = clamp(mates.indexOf(id) + offset, 0, mates.length - 1);
  place(id, panels.side[id], to);
}

export function setKeep(id: ViewId, keep: boolean): void {
  if (panels.keep[id] === keep) return;
  const visible = isVisible(id);
  hide(id);
  panels.keep[id] = keep;
  if (visible) show(id);
}

export function resetPanels(open: ViewId): void {
  Object.assign(panels, defaults(), { floating: { left: null, right: null } });
  show(open);
}

export const maxWidth = (): number => Math.max(MIN_WIDTH, Math.round(windowWidth.value * 0.45));
const windowWidth = ref(typeof window === "undefined" ? 1400 : window.innerWidth);
if (typeof window !== "undefined") window.addEventListener("resize", () => { windowWidth.value = window.innerWidth; });
/** 280 at 1400, growing slowly with the window, so the code gets the rest. */
export const defaultWidth = (): number => Math.round(clamp(280 + (windowWidth.value - 1400) * 0.07, 280, 360));
export const widthOf = (side: Side): number => panels.width[side] ?? defaultWidth();
export function setWidth(side: Side, width: number | null): void { panels.width[side] = width === null ? null : Math.round(clamp(width, MIN_WIDTH, maxWidth())); }
