import { contextBridge, ipcRenderer } from "electron";
import type { CdesignDesktopBridge, UpdateState } from "../src/desktop-bridge";

const bridge: CdesignDesktopBridge = {
  getInfo: () => ipcRenderer.invoke("cdesign:get-info"),
  pickFolder: () => ipcRenderer.invoke("cdesign:pick-folder"),
  installCli: () => ipcRenderer.invoke("cdesign:install-cli"),
  openLogs: () => ipcRenderer.invoke("cdesign:open-logs"),
  getUpdateState: () => ipcRenderer.invoke("cdesign:update-get-state"),
  checkForUpdates: () => ipcRenderer.invoke("cdesign:update-check"),
  quitAndInstall: () => ipcRenderer.invoke("cdesign:update-install"),
  onUpdateState: (listener: (state: UpdateState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: UpdateState) => listener(state);
    ipcRenderer.on("cdesign:update-state", handler);
    return () => {
      ipcRenderer.off("cdesign:update-state", handler);
    };
  },
  openExternal: (url: string) => ipcRenderer.invoke("cdesign:open-external", url),
};

contextBridge.exposeInMainWorld("cdesignDesktop", bridge);
