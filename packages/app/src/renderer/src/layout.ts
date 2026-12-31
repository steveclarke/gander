import { computed, ref, watch } from "vue";

/**
 * Where the panels sit and how big they are.
 *
 * Kept in localStorage rather than the config file: this is per-screen preference, it
 * changes on every drag, and routing each pixel through IPC to rewrite a JSON file on
 * disk would be a lot of machinery for something the renderer can own outright.
 */

export type Dock = "right" | "bottom";

const KEY = "gander.layout";

export interface Layout {
  notesDock: Dock;
  treeWidth: number;
  notesWidth: number;
  notesHeight: number;
}

const DEFAULTS: Layout = {
  notesDock: "right",
  treeWidth: 264,
  notesWidth: 320,
  notesHeight: 260,
};

export function parseLayout(value: unknown): Layout | null {
  if (
    typeof value !== "object" || value === null
    || Object.keys(value).length !== 4
    || !("notesDock" in value) || (value.notesDock !== "right" && value.notesDock !== "bottom")
    || !("treeWidth" in value) || typeof value.treeWidth !== "number" || !Number.isFinite(value.treeWidth)
    || !("notesWidth" in value) || typeof value.notesWidth !== "number" || !Number.isFinite(value.notesWidth)
    || !("notesHeight" in value) || typeof value.notesHeight !== "number" || !Number.isFinite(value.notesHeight)
  ) return null;
  return value as Layout;
}

function load(): Layout {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null) return { ...DEFAULTS };
    return parseLayout(JSON.parse(raw)) ?? { ...DEFAULTS };
  } catch {
    return { ...DEFAULTS };
  }
}

const state = load();

export const notesDock = ref<Dock>(state.notesDock);
export const treeWidth = ref(state.treeWidth);
export const notesWidth = ref(state.notesWidth);
export const notesHeight = ref(state.notesHeight);

watch([notesDock, treeWidth, notesWidth, notesHeight], () => {
  const next: Layout = {
    notesDock: notesDock.value,
    treeWidth: treeWidth.value,
    notesWidth: notesWidth.value,
    notesHeight: notesHeight.value,
  };
  localStorage.setItem(KEY, JSON.stringify(next));
});

/** Keeps a panel from being dragged to nothing, or wide enough to swallow the diff. */
export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Inbox panes have separate widths; the old tree preference follows the tree to the right. */
function panelWidth(key: string, fallback: number, minimum: number, maximum: number) {
  let stored = 0;
  try { stored = Number(localStorage.getItem(key)); } catch { /* No storage available in unit runners. */ }
  const width = ref(stored > 0 ? clamp(stored, minimum, maximum) : fallback);
  watch(width, value => localStorage.setItem(key, String(value)));
  return width;
}
const reviewTreePreference = ref<number | null>(null);
try {
  const saved = Number(localStorage.getItem("gander.review-tree-width"));
  if (saved > 0) reviewTreePreference.value = clamp(saved, 120, 520);
  else if (state.treeWidth !== DEFAULTS.treeWidth) reviewTreePreference.value = clamp(state.treeWidth, 120, 520);
} catch { /* No storage in unit runners. */ }
const viewportWidth = ref(typeof window === "undefined" ? 1400 : window.innerWidth);
if (typeof window !== "undefined") window.addEventListener("resize", () => { viewportWidth.value = window.innerWidth; });
export const reviewTreeWidth = computed({
  get: () => reviewTreePreference.value ?? clamp(140 + Math.round(Math.max(0, viewportWidth.value - 1400) * 0.28), 140, 320),
  set: width => { reviewTreePreference.value = clamp(width, 120, 520); localStorage.setItem("gander.review-tree-width", String(reviewTreePreference.value)); },
});
export const compactInboxWidth = panelWidth("gander.inbox-compact-width", 205, 170, 360);
export const fullInboxWidth = panelWidth("gander.inbox-full-width", 410, 340, 700);
