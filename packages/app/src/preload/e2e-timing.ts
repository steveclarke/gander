/** Observes real renderer events and visible fixture content before Playwright attaches. */
export function createE2eTiming(processStartedAt: number, measureLaunch: boolean) {
  const launch = { firstChange: null as number | null, list: null as number | null };
  let action: { kind: "click" | "finish"; key: string; start: number; firstChange: number | null; unlock: number | null } | null = null;
  const selectedKey = () => document.querySelector<HTMLElement>(".top-bar .command")?.dataset.inboxKey ?? null;

  function firstChangeVisible(key: string): boolean {
    const [repoId] = JSON.parse(key) as [string, number];
    const index = /^example\/speed-(\d+)$/.exec(repoId)?.[1];
    if (index === undefined) return false;
    const marker = new RegExp(`firstChangedLine${index}\\b`);
    return [...document.querySelectorAll(".view-line")].some(element => {
      if (!marker.test(element.textContent ?? "")) return false;
      if (element.closest<HTMLElement>(".editor")?.style.opacity === "0") return false;
      const viewport = element.closest(".monaco-editor")?.getBoundingClientRect();
      const line = element.getBoundingClientRect();
      return !!viewport && line.top >= viewport.top && line.bottom <= viewport.bottom && line.height > 0;
    });
  }

  function observe() {
    const now = Date.now();
    if (measureLaunch && now - processStartedAt < 30_000) {
      if (launch.list === null && document.querySelectorAll(".pull-row").length === 40) launch.list = now - processStartedAt;
      const key = selectedKey();
      if (launch.firstChange === null && key && firstChangeVisible(key)) launch.firstChange = now - processStartedAt;
    }
    if (action && now - action.start < 30_000) {
      const key = selectedKey();
      if (action.kind === "finish") {
        const focused = document.activeElement?.closest<HTMLElement>(".pull-row");
        if (action.firstChange === null && focused?.getBoundingClientRect().height) action.firstChange = now - action.start;
        if (action.unlock === null && key === null) action.unlock = now - action.start;
      } else if (key === action.key) {
        if (action.firstChange === null && firstChangeVisible(key)) action.firstChange = now - action.start;
        const note = document.querySelector<HTMLButtonElement>('button[aria-label="Add note (N)"]');
        if (action.unlock === null && note && !note.disabled) action.unlock = now - action.start;
      }
    }
    const launching = measureLaunch && now - processStartedAt < 30_000 && (launch.firstChange === null || launch.list === null);
    const measuring = action && now - action.start < 30_000 && (action.unlock === null || (measureLaunch && action.firstChange === null));
    if (!launching && !measuring) observer.disconnect();
  }

  // Hidden Chromium windows throttle timers. The real DOM changes are the
  // measurement events, including when a computed diff is uncovered.
  const observer = new MutationObserver(observe);
  function watchChanges() {
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    observe();
  }

  function start(kind: "click" | "finish", key: string) {
    action = { kind, key, start: Date.now(), firstChange: null, unlock: null };
    watchChanges();
  }

  document.addEventListener("click", event => {
    const key = (event.target as Element | null)?.closest<HTMLElement>(".pull-row")?.dataset.inboxKey;
    if (key) start("click", key);
  }, true);
  window.addEventListener("keydown", event => {
    const key = selectedKey();
    if (event.key === "f" && key) start("finish", key);
  }, true);
  document.addEventListener("focusin", observe);
  if (measureLaunch) watchChanges();
  return () => ({ launch: { ...launch }, action: action && { ...action } });
}
