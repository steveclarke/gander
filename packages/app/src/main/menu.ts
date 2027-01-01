import type { MenuItemConstructorOptions } from "electron";
import { DEFAULT_ZOOM_LEVEL, ZOOM_LEVEL_STEP } from "../zoom.js";

interface MenuActions {
  openSettings(): void;
  setZoom(level: number): void;
  currentZoom(): number;
  checkForUpdates?: () => void;
  command(id: string): void;
}

export function buildMenuTemplate(
  platform: NodeJS.Platform,
  appName: string,
  actions: MenuActions,
): MenuItemConstructorOptions[] {
  const settingsItem: MenuItemConstructorOptions = {
    id: "settings",
    label: platform === "darwin" ? "Settings…" : "Settings",
    accelerator: platform === "darwin" ? "Command+," : "Control+,",
    click: actions.openSettings,
  };

  const applicationMenu: MenuItemConstructorOptions = platform === "darwin"
    ? {
        label: appName,
        submenu: [
          { role: "about" },
          ...(actions.checkForUpdates
            ? [{ label: "Check for Updates…", click: actions.checkForUpdates } satisfies MenuItemConstructorOptions]
            : []),
          { type: "separator" },
          settingsItem,
          { type: "separator" },
          { role: "services" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit" },
        ],
      }
    : {
        label: "File",
        submenu: [
          { label: "Open Repository…", click: () => actions.command("open-repo") },
          { label: "Preferences", submenu: [settingsItem] },
          { type: "separator" },
          { role: "quit" },
        ],
      };

  const helpMenu: MenuItemConstructorOptions[] = actions.checkForUpdates && platform !== "darwin"
    ? [{ label: "Help", submenu: [{ label: "Check for Updates…", click: actions.checkForUpdates }] }]
    : [];

  return [
    applicationMenu,
    ...(platform === "darwin" ? [{ label: "File", submenu: [{ label: "Open Repository…", click: () => actions.command("open-repo") }] } as MenuItemConstructorOptions] : []),
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        // The keys are handled in the window; here they only say what they are.
        { label: "Pull Requests", accelerator: "Q", registerAccelerator: false, click: () => actions.command("list") },
        { label: "Review Files", click: () => actions.command("review") },
        { label: "Explorer", accelerator: "CommandOrControl+Shift+E", registerAccelerator: false, click: () => actions.command("explorer") },
        { label: "Current Diff", accelerator: "CommandOrControl+Shift+G", registerAccelerator: false, click: () => actions.command("changes") },
        { type: "separator" },
        { label: "Switch Pull Request…", accelerator: "CommandOrControl+E", registerAccelerator: false, click: () => actions.command("switch") },
        { type: "separator" },
        { label: "Show or Hide Left Side Bar", accelerator: "CommandOrControl+B", registerAccelerator: false, click: () => actions.command("left") },
        { label: "Show or Hide Right Side Bar", accelerator: "CommandOrControl+Alt+B", registerAccelerator: false, click: () => actions.command("right") },
        { label: "Reset Panel Layout", click: () => actions.command("reset") },
        { type: "separator" },
        { label: "Zoom In", accelerator: "CommandOrControl+Plus", click: () => actions.setZoom(actions.currentZoom() + ZOOM_LEVEL_STEP) },
        // Chromium delivers Cmd+= for an unshifted Cmd+ on most layouts; both are bound
        // so the key next to Backspace works without reaching for Shift.
        { label: "Zoom In", accelerator: "CommandOrControl+=", visible: false, click: () => actions.setZoom(actions.currentZoom() + ZOOM_LEVEL_STEP) },
        { label: "Zoom Out", accelerator: "CommandOrControl+-", click: () => actions.setZoom(actions.currentZoom() - ZOOM_LEVEL_STEP) },
        { label: "Actual Size", accelerator: "CommandOrControl+0", click: () => actions.setZoom(DEFAULT_ZOOM_LEVEL) },
        { type: "separator" },
        { role: "togglefullscreen" },
        { role: "toggleDevTools" },
      ],
    },
    { role: "windowMenu" },
    ...helpMenu,
  ];
}
