/** Contract between the Electron preload script and the viewer (`window.cdesignDesktop`); types only. */

export type UpdatePhase = "idle" | "checking" | "available" | "not-available" | "downloading" | "downloaded" | "error";
export type PackageFormat = "dev" | "nsis" | "appimage" | "other";

export interface UpdateState {
  phase: UpdatePhase;
  currentVersion: string;
  availableVersion?: string;
  progress?: number;
  releaseUrl?: string;
  message?: string;
  canAutoInstall: boolean;
  packageFormat: PackageFormat;
  checkedAt?: number;
  /** The installer was started and the app is about to quit. */
  installing?: boolean;
  /** The last install attempt failed or was refused; `message` says why. */
  installFailed?: boolean;
  /** An agent chat turn or website export is running, so the restart was refused. */
  busy?: boolean;
}

export interface DesktopInfo {
  version: string;
  platform: string;
  isPackaged: boolean;
  packageFormat: PackageFormat;
  canAutoInstall: boolean;
}

export interface CliInstallResult {
  ok: boolean;
  message: string;
}

export interface CdesignDesktopBridge {
  getInfo: () => Promise<DesktopInfo>;
  /** Native folder picker; resolves to the chosen absolute path, or null when cancelled. */
  pickFolder: () => Promise<string | null>;
  installCli: () => Promise<CliInstallResult>;
  /** Opens the folder holding `daemon.log` in the file manager. */
  openLogs: () => Promise<void>;
  getUpdateState: () => Promise<UpdateState>;
  checkForUpdates: () => Promise<UpdateState>;
  /** Resolves to whether the installer started; if not, the update state says why. */
  quitAndInstall: () => Promise<boolean>;
  onUpdateState: (listener: (state: UpdateState) => void) => () => void;
  openExternal: (url: string) => Promise<void>;
}

declare global {
  interface Window {
    cdesignDesktop?: CdesignDesktopBridge;
  }
}
