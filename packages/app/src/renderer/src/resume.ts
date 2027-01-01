import type { InboxKey } from "../../inbox.js";

/**
 * Where the reviewer was: the review that is open, the file last open in each one, and in
 * each file the line, the scroll position and which blocks of hidden lines were open.
 * Coming back lands on the same place, after another review or after a restart.
 */
export interface Spot {
  line: number | null; top: number; offset: number;
  /** The hidden blocks as the diff editor describes them, good only for this version of the file. */
  blocks?: { version: string; state: unknown };
}
export interface OpenReview { key: InboxKey; title: string }
/** How a file is shown. Each has its own lines on screen, so each keeps its own place. */
export type Reading = "diff" | "full" | "since";

const KEY = "gander.resume";
const LIMIT = 400;
let paths = new Map<string, string>();
let spots = new Map<string, Spot>();
let open: OpenReview | null = null;
let reading: Reading = "diff";
try {
  const saved = JSON.parse(localStorage.getItem(KEY) ?? "null") as { paths: [string, string][]; spots: [string, Spot][]; open?: OpenReview | null; reading?: Reading } | null;
  if (saved) {
    paths = new Map(saved.paths);
    spots = new Map(saved.spots);
    open = saved.open ?? null;
    // Since belongs to the current reading session; a reopened window starts
    // with the ordinary diff unless the reader was viewing the full file.
    reading = saved.reading === "full" ? "full" : "diff";
  }
} catch { /* A fresh start is the right answer to an unreadable record. */ }

let timer: ReturnType<typeof setTimeout> | undefined;
function write(): void {
  clearTimeout(timer);
  timer = undefined;
  try { localStorage.setItem(KEY, JSON.stringify({ paths: [...paths].slice(-LIMIT), spots: [...spots].slice(-LIMIT), open, reading })); } catch { /* Full storage loses a place, never a review. */ }
}
function save(): void { timer ??= setTimeout(write, 400); }
if (typeof window !== "undefined") window.addEventListener("beforeunload", write);

export const reviewId = (key: InboxKey): string => `${key.repoId}#${key.prNumber}`;
const spotId = (review: string, path: string, how: Reading): string => how === "diff" ? `${review}:${path}` : `${review}:${path}:${how}`;

export function rememberPath(review: string, path: string): void { paths.delete(review); paths.set(review, path); save(); }
export function lastPath(key: InboxKey): string | null { return paths.get(reviewId(key)) ?? null; }
export function rememberSpot(review: string, path: string, how: Reading, spot: Spot): void { const id = spotId(review, path, how); spots.delete(id); spots.set(id, spot); save(); }
export function lastSpot(review: string, path: string, how: Reading): Spot | null { return spots.get(spotId(review, path, how)) ?? null; }
/** The review open now, or null once it is left. What stood here at the last close is reopened. */
export function rememberOpen(review: OpenReview | null): void { open = review; save(); }
export function lastOpen(): OpenReview | null { return open; }
export function rememberReading(how: Reading): void { reading = how; save(); }
export function lastReading(): Reading { return reading; }
