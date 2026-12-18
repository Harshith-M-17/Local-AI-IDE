import { app, Menu, type BrowserWindow } from "electron";
import type { MenuCommand } from "../api/types.js";

/** Save and quick open are handled in the page, next to the editor's own keys. */
export function installMenu(window: BrowserWindow): void {
  const send = (command: MenuCommand) => () =>
    window.webContents.send("ide:menu", command);

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: "appMenu" },
      {
        label: "File",
        submenu: [
          { label: "New Project…", accelerator: "CmdOrCtrl+N", click: send("new-project") },
          { label: "Open Folder…", accelerator: "CmdOrCtrl+O", click: send("open-folder") },
          { type: "separator" },
          { label: "Close Tab", accelerator: "CmdOrCtrl+W", click: send("close-tab") },
        ],
      },
      { role: "editMenu" },
      {
        label: "View",
        submenu: [
          // Reloading would drop the chat and unsaved edits.
          ...(app.isPackaged ? [] : [{ role: "reload" as const }]),
          { role: "toggleDevTools" },
          { type: "separator" },
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      },
      { role: "windowMenu" },
    ])
  );
}
