import { contextBridge, ipcRenderer } from "electron";
import { createE2eTiming } from "./e2e-timing.js";
import { createGanderApi, initialWindowStateFromArguments } from "./api.js";

contextBridge.exposeInMainWorld("gander", createGanderApi(
  (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  (channel, listener) => {
    const handler = (_event: Electron.IpcRendererEvent, ...args: unknown[]): void => listener(...args);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  initialWindowStateFromArguments(process.argv),
));

if (process.env.GANDER_E2E === "1" && process.env.GANDER_E2E_TIMING) {
  const startedAt = Number(process.argv.find(arg => arg.startsWith("--gander-e2e-process-start="))?.split("=")[1]);
  if (Number.isFinite(startedAt)) contextBridge.exposeInMainWorld("ganderE2eTiming", createE2eTiming(startedAt, process.env.GANDER_E2E_TIMING === "speed"));
}
