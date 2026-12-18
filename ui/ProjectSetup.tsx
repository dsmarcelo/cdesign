import { useEffect, useRef, useState } from "react";
import { chooseProjectFolder, openDialog } from "./lib";

type Config = { mode: "react" | "html"; tailwind: boolean };
type Detected = { root: string; config: Config; existing: boolean };
/** `replace` is the id of a moved project this folder takes over. */
export type SetupRequest = { seq: number; replace?: { id: string; root: string } };

const modeName = { react: "React", html: "HTML" };

/** One setup flow for browser and desktop: pick a folder, see what is there, then open it or create a design. */
export function ProjectSetup({ request }: { request: SetupRequest }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [path, setPath] = useState("");
  const [found, setFound] = useState<Detected | null>(null);
  const [mode, setMode] = useState<Config["mode"]>("react");
  const [tailwind, setTailwind] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"" | "checking" | "saving">("");
  const desktop = window.cdesignDesktop;

  /** Cancelling (or typing another path) drops the answer of a request still in flight. */
  const abort = () => { pending.current?.abort(); pending.current = null; setBusy(""); };
  const run = async (kind: "checking" | "saving", url: string, init: RequestInit, done: (body: any) => void) => {
    abort();
    const ctl = (pending.current = new AbortController());
    setBusy(kind);
    setError("");
    try {
      const r = await fetch(url, { ...init, signal: ctl.signal });
      const body = await r.json();
      if (ctl.signal.aborted) return;
      if (!r.ok) setError(body.error || "Request failed");
      else done(body);
    } catch {
      if (!ctl.signal.aborted) setError("Could not reach the viewer. Try again.");
    } finally {
      if (pending.current === ctl) (pending.current = null, setBusy(""));
    }
  };

  const check = (root: string) =>
    run("checking", "/__cd/setup?root=" + encodeURIComponent(root), {}, (body: Detected) => {
      setFound(body);
      setMode(body.config.mode);
      setTailwind(body.config.tailwind);
    });

  const edit = (value: string) => { abort(); setPath(value); setFound(null); setError(""); };

  const pick = async () => {
    const { root } = await chooseProjectFolder(desktop, () => null);
    if (!root) return false;
    edit(root);
    void check(root);
    return true;
  };

  useEffect(() => {
    if (!request.seq) return;
    edit("");
    if (!desktop) openDialog(dialogRef.current);
    else void pick().then((picked) => picked && openDialog(dialogRef.current));
  }, [request.seq]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!found) return void (path.trim() && check(path.trim()));
    // an existing design is opened as it is: no options, so its configuration is never rewritten
    const body = { root: found.root, ...(found.existing ? {} : { mode, tailwind }) };
    void run("saving", "/__cd/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, async (project: { id: string; url: string }) => {
      const old = request.replace;
      if (old && old.id !== project.id) await fetch(`/__cd/projects/${old.id}/remove`, { method: "POST" }).catch(() => {});
      location.href = project.url;
    });
  };

  return (
    <dialog id="setup-dialog" ref={dialogRef} aria-labelledby="setup-title" onClose={abort}>
      <form onSubmit={submit}>
        <h2 id="setup-title">{request.replace ? "Locate moved project" : "Add project"}</h2>
        {request.replace && <p className="setup-note">Was at <code>{request.replace.root}</code></p>}
        {desktop ? (
          <div className="setup-row">
            <code className="setup-path">{path}</code>
            <button type="button" disabled={busy === "saving"} onClick={() => void pick()}>Choose another folder…</button>
          </div>
        ) : (
          <label className="setup-field">
            Project folder
            <input autoFocus type="text" value={path} placeholder="/absolute/path/to/project" spellCheck={false} disabled={busy === "saving"} aria-invalid={error && !found ? true : undefined} aria-describedby="setup-error" onChange={(e) => edit(e.target.value)} />
          </label>
        )}
        {found?.existing && (
          <p>
            Existing design in <code>{found.root}</code>: {modeName[found.config.mode]}, Tailwind CSS {found.config.tailwind ? "on" : "off"}. Opening it keeps this configuration.
          </p>
        )}
        {found && !found.existing && (
          <>
            <p>No design yet in <code>{found.root}</code>. A <code>design/</code> folder will be created there.</p>
            <fieldset disabled={busy === "saving"}>
              <legend>Pages are written in</legend>
              <label><input type="radio" name="mode" checked={mode === "react"} onChange={() => setMode("react")} /> React (TSX)</label>
              <label><input type="radio" name="mode" checked={mode === "html"} onChange={() => setMode("html")} /> HTML</label>
              <label><input type="checkbox" checked={tailwind} onChange={(e) => setTailwind(e.target.checked)} /> Use Tailwind CSS</label>
            </fieldset>
          </>
        )}
        <p id="setup-error" className="setup-error" role="alert">{error}</p>
        <p className="setup-note" role="status">{busy === "checking" ? "Checking the folder…" : busy === "saving" ? "Setting up… Closing now does not undo files already written." : ""}</p>
        <div className="setup-actions">
          <button type="button" onClick={() => dialogRef.current?.close()}>Cancel</button>
          <button type="submit" className="go" disabled={Boolean(busy) || !path.trim()} aria-busy={Boolean(busy)}>
            {!found ? "Continue" : found.existing ? "Open project" : "Create project"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
