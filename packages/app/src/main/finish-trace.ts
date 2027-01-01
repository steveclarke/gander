/** Opt-in timings for the disposable Electron performance fixture. */
export function finishTrace(stage: string, key: string, data?: object): void {
  if (process.env.GANDER_E2E === "1" && process.env.GANDER_TRACE_FINISH === "1") {
    console.log("FINISH_TRACE", JSON.stringify({ at: Date.now(), stage, key, ...data }));
  }
}
