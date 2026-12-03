interface QuitEvent {
  preventDefault: () => void;
}

interface QuitableApp {
  on(event: "before-quit" | "will-quit", listener: (event: QuitEvent) => void): unknown;
  quit(): void;
}

/**
 * Releases app services only once Electron is committed to quitting (`will-quit`, after every window
 * has closed), so a cancelled or failed quit leaves them running. `onQuitting` fires for every quit
 * that is not cancelled, which is when closing a window must stop hiding it to the tray.
 */
export function bindQuitLifecycle(
  app: QuitableApp,
  hooks: { consumeCancelledQuit: () => boolean; onQuitting: () => void; cleanup: () => Promise<void> }
): void {
  app.on("before-quit", (event) => {
    if (hooks.consumeCancelledQuit()) {
      event.preventDefault();
      return;
    }
    hooks.onQuitting();
  });

  let cleanedUp = false;
  app.on("will-quit", (event) => {
    if (cleanedUp) return;
    event.preventDefault();
    void hooks.cleanup().finally(() => {
      cleanedUp = true;
      // Electron only drops the cancelled quit once this handler has returned; a microtask is too early.
      setTimeout(() => app.quit(), 0);
    });
  });
}
