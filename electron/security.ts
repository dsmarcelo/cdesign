import type { BrowserWindowConstructorOptions } from "electron";

interface NavigationEvent {
  url: string;
  isMainFrame: boolean;
  preventDefault: () => void;
}

interface GuardedContents {
  on(event: "will-frame-navigate" | "will-redirect", listener: (event: NavigationEvent) => void): unknown;
  on(event: "did-create-window", listener: (window: { webContents: GuardedContents }) => void): unknown;
  setWindowOpenHandler(
    handler: (details: { url: string }) =>
      | { action: "deny" }
      | { action: "allow"; overrideBrowserWindowOptions: BrowserWindowConstructorOptions }
  ): void;
}

interface FrameLike {
  url: string;
}

interface SenderEvent {
  sender: unknown;
  senderFrame: FrameLike | null;
}

interface TrustedWindow {
  isDestroyed(): boolean;
  webContents: { mainFrame: FrameLike };
}

function parseWebUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

export function isWebUrl(raw: string): boolean {
  return parseWebUrl(raw) !== null;
}

/**
 * The daemon's own origins: `http://localhost:<port>` (project picker) and `http://<id>.localhost:<port>`
 * (one label per project). Anything else, including 127.0.0.1, other ports and other schemes, is foreign.
 */
export function isTrustedUrl(raw: string, daemonPort: number): boolean {
  const url = parseWebUrl(raw);
  if (!url || url.protocol !== "http:" || !Number.isInteger(daemonPort) || daemonPort <= 0) return false;
  if (url.username || url.password || url.port !== String(daemonPort)) return false;
  return url.hostname === "localhost" || /^(?:rp-[a-f0-9]{20}\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.localhost$/.test(url.hostname);
}

/** A privileged IPC call must come from the main frame of the main window, on a daemon origin. */
export function isTrustedSender(event: SenderEvent, win: (TrustedWindow & { webContents: unknown }) | null, daemonPort: number): boolean {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return false;
  const frame = event.senderFrame;
  return frame !== null && frame === win.webContents.mainFrame && isTrustedUrl(frame.url, daemonPort);
}

/**
 * Keeps a window, and any window it opens, on the daemon's origins. External web links the user
 * follows open in the system browser; every other target (data:, file:, foreign hosts) is dropped.
 */
export function guardNavigation(
  contents: GuardedContents,
  daemonPort: () => number,
  openExternal: (url: string) => void,
  childWindowOptions: BrowserWindowConstructorOptions
): void {
  contents.on("will-frame-navigate", (event) => {
    if (isTrustedUrl(event.url, daemonPort())) return;
    event.preventDefault();
    if (event.isMainFrame && isWebUrl(event.url)) openExternal(event.url);
  });
  contents.on("will-redirect", (event) => {
    if (!isTrustedUrl(event.url, daemonPort())) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (isTrustedUrl(url, daemonPort())) {
      return { action: "allow", overrideBrowserWindowOptions: childWindowOptions };
    }
    if (isWebUrl(url)) openExternal(url);
    return { action: "deny" };
  });
  contents.on("did-create-window", (child) => {
    guardNavigation(child.webContents, daemonPort, openExternal, childWindowOptions);
  });
}
