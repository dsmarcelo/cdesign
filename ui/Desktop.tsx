import { useEffect, useState } from "react";
import type { CliInstallResult, UpdateState } from "../src/desktop-bridge";
import { describeUpdate } from "./lib";

/** Update state pushed by the desktop app; null in a browser, where `/__cd/update` keeps handling updates. */
export function useDesktopUpdate(): UpdateState | null {
  const [state, setState] = useState<UpdateState | null>(null);
  useEffect(() => {
    const bridge = window.cdesignDesktop;
    if (!bridge) return;
    let live = true;
    bridge.getUpdateState().then((s) => live && s && setState(s), () => {});
    const off = bridge.onUpdateState((s) => setState(s));
    return () => {
      live = false;
      off();
    };
  }, []);
  return state;
}

/** Restart & Update / Retry / Check controls with the app's status line (busy-guard and failure reasons). */
export function DesktopUpdate({ state, compact }: { state: UpdateState | null; compact?: boolean }) {
  const view = describeUpdate(state);
  const [pending, setPending] = useState(false);
  const bridge = window.cdesignDesktop;
  if (!bridge || !view.action) return null;
  const { kind, label, disabled } = view.action;
  const hide = compact && kind === "check"; // the top bar only shows an update that needs attention
  const run = async () => {
    setPending(true);
    try {
      if (kind === "check") await bridge.checkForUpdates();
      else await bridge.quitAndInstall();
    } catch {
      /* the updater state carries the reason */
    } finally {
      setPending(false);
    }
  };
  return (
    <>
      {view.text && !hide && (
        <span className="desktop-update-text" role={view.alert ? "alert" : "status"} data-alert={view.alert || undefined}>
          {view.text}
        </span>
      )}
      {!hide && (
        <button type="button" className="update-app" disabled={disabled || pending} onClick={run}>
          {label}
        </button>
      )}
    </>
  );
}

/** App version and the way to the logs; shown only in the desktop app. */
export function DesktopAbout() {
  const bridge = window.cdesignDesktop;
  const [version, setVersion] = useState("");
  useEffect(() => {
    void bridge?.getInfo().then((info) => setVersion(info.version), () => {});
  }, []);
  if (!bridge) return null;
  return (
    <>
      {version && <span className="desktop-update-text">cdesign {version}</span>}
      <button type="button" onClick={() => void bridge.openLogs().catch(() => {})}>
        Open logs
      </button>
    </>
  );
}

/** Installs the stable `cdesign` launcher and registers the MCP server; shown only in the desktop app. */
export function InstallCliButton() {
  const bridge = window.cdesignDesktop;
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CliInstallResult | null>(null);
  if (!bridge) return null;
  const run = async () => {
    setBusy(true);
    try {
      setResult(await bridge.installCli());
    } catch (e) {
      setResult({ ok: false, message: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" disabled={busy} onClick={run}>
        Install CLI / Register MCP
      </button>
      {result && (
        <pre className="desktop-cli-result" role={result.ok ? "status" : "alert"} data-ok={result.ok}>
          {result.message}
        </pre>
      )}
    </>
  );
}
