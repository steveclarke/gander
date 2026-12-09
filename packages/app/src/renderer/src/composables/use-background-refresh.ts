import { onBeforeUnmount, watch } from "vue";
import type { Store } from "../store.js";

const POLL_MS = 30_000;
const HEALTH_MS = 15_000;

/**
 * Keeps what is on screen honest without the reviewer asking: the open review is re-read
 * on a slow poll, the service is pinged on a faster one, and coming back to the window
 * refreshes everything at once.
 */
export function useBackgroundRefresh(store: Store, hasLoadedView: () => boolean): void {
  // One refresh at a time. The poll and the focus handler both fire on a window the
  // reviewer just came back to, and the second one would read a half-written view.
  let refreshing = false;
  let reconnectPending = false;

  async function refreshOnce(reconnected = false): Promise<void> {
    if (!hasLoadedView()) return;
    if (refreshing) {
      reconnectPending ||= reconnected;
      return;
    }
    refreshing = true;
    try {
      await store.refresh();
    } finally {
      refreshing = false;
      if (reconnectPending) {
        reconnectPending = false;
        void refreshOnce();
      }
    }
  }

  // Coming forward runs both through onFocus, so hidden windows can skip scheduled polling.
  const poll = setInterval(() => { if (document.visibilityState !== "hidden") void refreshOnce(); }, POLL_MS);
  const health = setInterval(() => { if (document.visibilityState !== "hidden") void store.checkService(); }, HEALTH_MS);

  watch(() => store.serviceStatus, (status, previous) => {
    if (status.state !== "connected" && status.state !== "newer") return;
    const wasUnavailable = previous.state === "unreachable" || previous.state === "incompatible";
    if (!wasUnavailable && status.recoveryGeneration === previous.recoveryGeneration) return;
    // Health alone does not refresh the authored state or repopulate a failed list.
    void refreshOnce(true);
    if (store.prsError !== null) void store.refreshPrs();
  });

  function onFocus(): void {
    void store.checkService();
    void refreshOnce();
    // A pull request opened elsewhere — a browser, an agent, `gh pr create` — is the
    // usual reason the reviewer comes back to the window at all.
    void store.refreshPrs();
  }

  window.addEventListener("focus", onFocus);

  onBeforeUnmount(() => {
    clearInterval(poll);
    clearInterval(health);
    window.removeEventListener("focus", onFocus);
  });
}
