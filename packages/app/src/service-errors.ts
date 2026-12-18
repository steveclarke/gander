import { isUnreachableReason } from "@gander/shared";

export const UNSAVED_CHANGE = "This change was not saved and will not be retried.";
export const STALE_SERVICE_DATA_WRITE_ERROR = "This review is showing cached service data. Refresh it after the service reconnects before making changes. " + UNSAVED_CHANGE;

export const OUTDATED_TERMINAL_DIFF = "The final head or base branch differs from the displayed diff. Checkoffs and new notes are unavailable.";

export function isReviewConnectionError(message: string): boolean {
  if (message === STALE_SERVICE_DATA_WRITE_ERROR) return true;
  const reason = message.endsWith(UNSAVED_CHANGE) ? message.slice(0, -UNSAVED_CHANGE.length).trimEnd() : message;
  return isUnreachableReason(reason)
    || reason.startsWith("Gander service unreachable at ")
    || /^https?:\/\/\S+ (?:answered \d+ on \/healthz|is not a Gander service)$/.test(reason);
}
