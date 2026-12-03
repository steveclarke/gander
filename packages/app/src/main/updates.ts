import type { AppUpdater, UpdateDownloadedEvent, UpdateInfo } from "electron-updater";

interface UpdatePrompts {
  currentVersion(): string;
  showUpToDate(version: string): Promise<void>;
  confirmRestart(version: string): Promise<boolean>;
  showError(message: string): void;
}

type Updater = Pick<
  AppUpdater,
  "autoDownload" | "autoInstallOnAppQuit" | "checkForUpdates" | "on" | "quitAndInstall"
>;

export interface UpdateController {
  checkAtStartup(): void;
  checkManually(): void;
}

export function supportsInPlaceUpdates(
  isPackaged: boolean,
  platform: NodeJS.Platform,
  appImagePath: string | undefined,
  updateConfigExists: boolean,
): boolean {
  if (!isPackaged || !updateConfigExists) return false;
  if (platform === "darwin" || platform === "win32") return true;
  // electron-updater can update the AppImage itself, but an unpacked Linux build
  // has no artifact to replace. APPIMAGE is set by the AppImage runtime.
  return platform === "linux" && Boolean(appImagePath);
}

export function createUpdateController(updater: Updater, prompts: UpdatePrompts): UpdateController {
  interface Check {
    manual: boolean;
    running: boolean;
    reportedErrors: WeakSet<Error>;
  }
  let latestCheck: Check | undefined;

  // Downloading does not alter the running app. Installation always remains an
  // explicit reviewer choice, including when the app later quits.
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = false;

  const reportError = (error: Error, check = latestCheck): void => {
    if (check?.reportedErrors.has(error)) return;
    check?.reportedErrors.add(error);
    if (check?.manual) prompts.showError(error.message);
    else console.error("Gander update failed:", error);
  };

  updater.on("error", (error) => reportError(error));
  updater.on("update-not-available", (_info: UpdateInfo) => {
    const check = latestCheck;
    if (!check?.manual) return;
    void prompts.showUpToDate(prompts.currentVersion()).catch((error: Error) => reportError(error, check));
  });
  updater.on("update-downloaded", (info: UpdateDownloadedEvent) => {
    const check = latestCheck;
    void prompts.confirmRestart(info.version).then((restart) => {
      if (restart) updater.quitAndInstall();
    }).catch((error: Error) => reportError(error, check));
  });

  const check = (manual: boolean): void => {
    // A manual request can join the startup check or its download. Delivery can
    // fail after the check resolves, since electron-updater downloads separately.
    if (latestCheck?.running) {
      latestCheck.manual ||= manual;
      return;
    }
    const attempt: Check = { manual, running: true, reportedErrors: new WeakSet() };
    latestCheck = attempt;
    void updater.checkForUpdates()
      .then((result) => result?.downloadPromise)
      .catch((error: unknown) => {
        reportError(error instanceof Error ? error : new Error(String(error)), attempt);
      })
      .finally(() => { attempt.running = false; });
  };

  return {
    checkAtStartup: () => check(false),
    checkManually: () => check(true),
  };
}

export async function loadUpdateController(prompts: UpdatePrompts): Promise<UpdateController> {
  // electron-updater is CommonJS. Its documented ESM interop path is a default
  // import followed by destructuring rather than a named import.
  const electronUpdater = await import("electron-updater");
  const { autoUpdater } = electronUpdater.default;
  return createUpdateController(autoUpdater, prompts);
}
