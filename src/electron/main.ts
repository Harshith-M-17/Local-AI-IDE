import "./environment.js";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog } from "electron";
import { ProjectRunner } from "../backend/services/project-runner.js";
import { registerIpc } from "./ipc.js";
import { installMenu } from "./menu.js";
import {
  APP_ORIGIN,
  registerAppScheme,
  serveRenderer,
} from "./renderer-protocol.js";

// Set by scripts/dev.mjs to load the interface from Vite with hot reload.
const devUrl = app.isPackaged ? undefined : process.env.IDE_DEV_URL;
const origin = devUrl ? new URL(devUrl).origin : APP_ORIGIN;
const runner = new ProjectRunner();
let window: BrowserWindow | undefined;

function createWindow(): BrowserWindow {
  const created = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    backgroundColor: "#0b0e12",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 17 },
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
    },
  });

  created.once("ready-to-show", () => created.show());

  // The page never needs to open windows or leave its own origin.
  created.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  created.webContents.on("will-navigate", (event) => {
    if (new URL(event.url).origin !== origin) event.preventDefault();
  });

  // The page blocks unloading while a file has unsaved changes.
  created.webContents.on("will-prevent-unload", (event) => {
    const choice = dialog.showMessageBoxSync(created, {
      type: "warning",
      message: "You have unsaved changes.",
      detail: "They will be lost if you close the window.",
      buttons: ["Cancel", "Discard Changes"],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice === 1) event.preventDefault();
  });

  return created;
}

async function start(): Promise<void> {
  serveRenderer();
  window = createWindow();
  registerIpc(window, runner, origin);
  installMenu(window);
  await window.loadURL(`${origin}/`);
}

if (app.requestSingleInstanceLock()) {
  registerAppScheme();

  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });

  app.on("window-all-closed", () => app.quit());

  // The user's project runs in its own process group and would outlive us.
  app.on("will-quit", (event) => {
    if (!runner.status().running) return;
    event.preventDefault();
    void runner.stop().finally(() => app.exit());
  });

  // Not awaited at the top level: Electron is only ready once this file loaded.
  app.whenReady().then(start).catch((error: unknown) => {
    dialog.showErrorBox("Local AI IDE could not start", String(error));
    app.exit(1);
  });
} else {
  app.quit();
}
