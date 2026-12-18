import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { IdeBridge } from "../api/types.js";

function listen<T>(channel: string, listener: (value: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.off(channel, handler);
}

const bridge: IdeBridge = {
  call: (method, args) => ipcRenderer.invoke("ide:call", method, args),
  onAgentEvent: (listener) => listen("ide:agent-event", listener),
  onMenu: (listener) => listen("ide:menu", listener),
};

contextBridge.exposeInMainWorld("ide", bridge);
