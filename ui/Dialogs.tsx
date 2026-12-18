import type { WebsiteCheck } from "../src/readiness";
import { useEffect, useRef, useState } from "react";
import { openDialog, type TunnelInfo } from "./lib";

export function UpdateDialog({
  dialogRef,
  message,
}: {
  dialogRef: React.RefObject<HTMLDialogElement | null>;
  message: string;
}) {
  return (
    <dialog id="update-dialog" ref={dialogRef} aria-label="Update cdesign">
      <p id="update-message" role="status">
        {message}
      </p>
      <form method="dialog">
        <button type="submit">Close</button>
      </form>
    </dialog>
  );
}

export function TunnelDialog({
  dialogRef,
  remote,
  tunnel,
  busy,
  busyLabel,
  onAction,
  onCopy,
}: {
  dialogRef: React.RefObject<HTMLDialogElement | null>;
  remote: boolean;
  tunnel: TunnelInfo | null;
  busy: boolean;
  busyLabel: string;
  onAction: (path: string, label: string) => void;
  onCopy: () => void;
}) {
  const url = tunnel?.url || null;
  const message = busy
    ? busyLabel
    : tunnel?.starting
      ? "Starting tunnel…"
      : tunnel?.error
        ? "Tunnel unavailable: " + tunnel.error
        : url
          ? "Tunnel: "
          : "Tunnel offline";

  return (
    <dialog id="tunnel-dialog" ref={dialogRef} aria-labelledby="tunnel-title">
      <h2 id="tunnel-title">Tunnel</h2>
      <div id="tunnel-status" className="tunnel-status" role="status" aria-live="polite" title={url || message}>
        {message}
        {url && !busy && (
          <a href={url} target="_blank" rel="noopener">
            {url}
          </a>
        )}
      </div>
      <div id="tunnel-actions" hidden={remote} style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 14 }}>
        <button id="tunnel-copy" type="button" hidden={!url} onClick={onCopy}>
          Copy link
        </button>
        <button
          id="tunnel-start"
          type="button"
          className="go"
          hidden={Boolean(url) || Boolean(tunnel?.starting)}
          disabled={busy}
          onClick={() => onAction("/__cd/tunnel", "Starting tunnel…")}
        >
          Start tunnel
        </button>
        <button
          id="tunnel-restart"
          type="button"
          hidden={!url}
          disabled={busy}
          onClick={() => onAction("/__cd/tunnel/restart", "Restarting tunnel…")}
        >
          Restart tunnel
        </button>
        <button
          id="tunnel-stop"
          type="button"
          hidden={!url}
          disabled={busy}
          onClick={() => onAction("/__cd/tunnel/stop", "Stopping tunnel…")}
        >
          Stop tunnel
        </button>
      </div>
      <form method="dialog">
        <button>Close</button>
      </form>
    </dialog>
  );
}

type WebsiteInfo = {
  name: string;
  pages: string[];
  selected: string[];
  start: string;
  publishing: {
    origin?: string;
    configured: boolean;
    setup: string;
    previous?: { name: string; url: string; publishedAt: string };
  };
};

export function WebsiteDialog({
  openSeq,
  onToast,
}: {
  openSeq: number;
  onToast: (t: string) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [info, setInfo] = useState<WebsiteInfo | null>(null);
  const [name, setName] = useState("");
  const [start, setStart] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [status, setStatus] = useState("");
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [showCopy, setShowCopy] = useState(true);
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState<WebsiteCheck | null>(null);
  const urlRef = useRef<HTMLInputElement>(null);

  // Readiness follows the current choices; a reply for older ones is dropped.
  const trimmed = name.trim();
  useEffect(() => {
    setCheck(null);
    if (!openSeq || busy || !trimmed || !selected.length || !start) return;
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const res = await fetch("/__cd/website/check", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: trimmed, start, pages: selected }),
        });
        if (res.ok && current) setCheck(await res.json());
      } catch {
        /* export and publish report their own errors */
      }
    }, 500);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [openSeq, busy, trimmed, start, selected]);

  useEffect(() => {
    if (!openSeq) return;
    (async () => {
      try {
        const res = await fetch("/__cd/website");
        const data: WebsiteInfo & { error?: string } = await res.json();
        if (!res.ok) throw Error(data.error);
        setInfo(data);
        setName(data.name);
        setSelected(data.selected);
        setStart(data.start || "");
        const prev = data.publishing.previous;
        setStatus(
          prev
            ? "Last published: " + new Date(prev.publishedAt).toLocaleString()
            : data.pages.length
              ? "Choose a starting page, then preview or publish."
              : "No pages found in design/pages."
        );
        setResultUrl(prev?.url ?? null);
        setShowCopy(true);
        openDialog(dialogRef.current);
      } catch (e) {
        onToast(String(e));
      }
    })();
  }, [openSeq]);

  const run = async (action: "export" | "publish") => {
    if (busy || !formRef.current?.reportValidity()) return;
    if (!selected.includes(start)) {
      setStatus("Select the starting page in Pages to include.");
      return;
    }
    setBusy(true);
    setStatus(action === "publish" ? "Building and publishing website…" : "Building website…");
    // The published address stays on screen: it keeps working while, and if, this attempt fails.
    const published = info?.publishing.previous?.name === name.trim() ? info.publishing.previous.url : null;
    setResultUrl(action === "publish" ? published : null);
    setShowCopy(true);
    const poll =
      action === "publish" &&
      setInterval(async () => {
        const stage = await fetch("/__cd/website/stage").then((r) => r.json(), () => null);
        if (stage?.stage) setStatus(stage.stage);
      }, 500);
    try {
      const res = await fetch("/__cd/website/" + action, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: name.trim(), start, pages: selected }),
      });
      const result = await res.json();
      if (!res.ok) throw Error(result.error);
      if (poll) clearInterval(poll);
      setResultUrl(result.url);
      setShowCopy(action === "publish");
      setStatus(
        action === "publish"
          ? "Published. Anyone with the link can view this website."
          : "Export ready. This preview is available on this computer; publish to get a shareable link."
      );
      if (action === "publish" && info) {
        setInfo({ ...info, publishing: { ...info.publishing, previous: { name: name.trim(), ...result } } });
      }
    } catch (e) {
      if (poll) clearInterval(poll);
      // A deployment that may have gone live says so itself; do not claim otherwise.
      const kept = action === "publish" && published && !/may already be live/.test(String(e));
      setStatus(String(e) + (kept ? "\nThe previously published version was not replaced." : ""));
    } finally {
      if (poll) clearInterval(poll);
      setBusy(false);
    }
  };

  const copy = () =>
    resultUrl &&
    navigator.clipboard.writeText(resultUrl).then(
      () => onToast("Link copied"),
      () => {
        urlRef.current?.select();
        onToast("Could not copy. The address is selected.");
      }
    );
  const problems = check ? [...check.problems, ...check.publishProblems.filter(() => info?.publishing.configured)] : [];

  return (
    <dialog
      id="website-dialog"
      ref={dialogRef}
      aria-labelledby="website-title"
      onCancel={(e) => {
        if (busy) e.preventDefault();
      }}
    >
      <form
        id="website-form"
        ref={formRef}
        onSubmit={(e) => {
          e.preventDefault();
          run("publish");
        }}
      >
        <h2 id="website-title">Export website</h2>
        <p>
          <b>Export &amp; preview</b> writes files to .cdesign/export and opens them on this computer only. <b>Publish</b> puts them
          at a named public address. For a removable unlisted link (anyone with it can view), use Share in the project menu.
        </p>
        <label>
          Website name{" "}
          <input
            id="website-name"
            required
            pattern="[a-z0-9][a-z0-9-]*"
            maxLength={63}
            value={name}
            disabled={busy}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          Starting page{" "}
          <select id="website-start" required value={start} disabled={busy} onChange={(e) => setStart(e.target.value)}>
            {(info?.pages ?? []).map((p) => (
              <option key={p} value={p} disabled={!selected.includes(p)}>
                {p.replace("design/pages/", "")}
              </option>
            ))}
          </select>
        </label>
        <fieldset>
          <legend>Pages to include</legend>
          <div id="website-pages">
            {(info?.pages ?? []).map((p) => (
              <label key={p}>
                <input
                  type="checkbox"
                  value={p}
                  checked={selected.includes(p)}
                  disabled={busy}
                  onChange={(e) => {
                    const next = e.target.checked ? [...selected, p] : selected.filter((x) => x !== p);
                    setSelected(next);
                    if (!next.includes(start)) setStart(next[0] || "");
                  }}
                />
                {p.replace("design/pages/", "")}
              </label>
            ))}
          </div>
        </fieldset>
        <p id="website-address">
          {(info?.publishing.origin || "https://cdesign-ds.vercel.app") + "/" + name.trim() + "/"}
        </p>
        {selected.length > 0 && start && (
          <p id="website-summary">
            {selected.length} page{selected.length === 1 ? "" : "s"}, opening on {start.replace("design/pages/", "")}. Each page is
            included once: flow layouts and repeated states are not (open a state by adding #name to the page address). Links to
            pages left out stop the export. Prototypes, previews, comments and the viewer are never included.
          </p>
        )}
        {problems.length > 0 && (
          <ul id="website-problems" role="alert">
            {problems.map((p) => (
              <li key={p.message}>
                {p.message}
                <small>{p.fix}</small>
              </li>
            ))}
          </ul>
        )}
        {info?.publishing.previous?.name === trimmed && (
          <p id="website-published">
            Published {new Date(info.publishing.previous.publishedAt).toLocaleString()}.
            {check?.changed === true && " Local pages have changed since."}
            {check?.changed === false && " Local pages match it."} Updating replaces it at the same address; pages you leave out go
            offline. cdesign cannot delete a published website.
          </p>
        )}
        <p id="website-status" role="status" aria-live="polite">
          {status}
        </p>
        <details id="website-setup" hidden={Boolean(info?.publishing.configured)}>
          <summary>Set up Vercel publishing</summary>
          <p>Link a dedicated shared Vercel project once in your terminal. Replace the origin with its assigned domain.</p>
          <pre id="website-instructions">{info?.publishing.setup ?? ""}</pre>
        </details>
        <p id="website-result" hidden={!resultUrl}>
          <input id="website-url" ref={urlRef} readOnly aria-label="Website address" value={resultUrl ?? ""} onFocus={(e) => e.target.select()} />{" "}
          <a id="website-open" href={resultUrl ?? undefined} target="_blank" rel="noopener">
            Open website
          </a>{" "}
          <button id="website-copy" type="button" hidden={!showCopy} disabled={busy} onClick={copy}>
            Copy link
          </button>
        </p>
        <footer>
          <button id="website-close" type="button" disabled={busy} onClick={() => dialogRef.current?.close()}>
            Close
          </button>
          <button id="website-preview" type="button" disabled={busy} onClick={() => run("export")}>
            Export &amp; preview
          </button>
          <button
            id="website-publish"
            className="go"
            type="submit"
            disabled={busy || !info?.publishing.configured}
          >
            {info?.publishing.previous?.name === name.trim() ? "Update website" : "Publish website"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

type ShareInfo = {
  configured: boolean;
  setup: string;
  shares: { name: string; url: string; publishedAt: string; flowId?: string; flowTitle?: string; pages?: string[]; page?: string }[];
};

/** Base design/pages files of a flow's frames, in frame order. An estimate for the dialog; `shareFlow` decides which pages are published. */
const flowPages = (flow: { frames: { page: string }[] } | null) =>
  [...new Set((flow?.frames ?? []).map((f) => f.page.split("#")[0]))].filter((p) => /^design\/pages\/.+\.(html|tsx)$/.test(p));

export function ShareDialog({
  openSeq,
  flow,
  onToast,
}: {
  openSeq: number;
  flow: { id: string; title: string; frames: { page: string }[] } | null;
  onToast: (t: string) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const [info, setInfo] = useState<ShareInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; spin: boolean }>({ text: "", spin: false });
  const [newUrl, setNewUrl] = useState("");
  const [armedDel, setArmedDel] = useState<string | null>(null);
  const armedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const pages = flowPages(flow);
  const canShare = !!flow && pages.length > 0;

  const copyUrl = (url: string) =>
    navigator.clipboard.writeText(url).then(
      () => onToast("Link copied"),
      () => {
        urlInputRef.current?.select();
        onToast("Press Ctrl+C to copy the link");
      }
    );

  const refresh = async () => {
    const r = await fetch("/__cd/shares");
    const j = await r.json();
    if (!r.ok) throw Error(j.error);
    setInfo(j);
  };

  useEffect(() => {
    if (!openSeq) return;
    setNewUrl("");
    setStatus({ text: "", spin: false });
    setInfo(null);
    openDialog(dialogRef.current);
    refresh().catch((e) => setStatus({ text: String(e.message || e), spin: false }));
  }, [openSeq]);

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await work();
      await refresh();
    } catch (e: unknown) {
      setStatus({ text: String((e as Error)?.message || e), spin: false });
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      id="share-dialog"
      ref={dialogRef}
      aria-labelledby="share-title"
      onCancel={(e) => {
        if (busy) e.preventDefault();
      }}
    >
      <div id="share-box">
        <h2 id="share-title">Share flow</h2>
        <p id="share-page">
          {!flow
            ? "Open a flow to share it."
            : canShare
              ? `Flow: ${flow.title} · ${pages.length} page${pages.length === 1 ? "" : "s"}`
              : `Flow: ${flow.title} has no pages from design/pages to share.`}
        </p>
        <div>
          <button
            id="share-create"
            className="go"
            disabled={busy || !canShare || !info?.configured}
            onClick={() =>
              run(async () => {
                setNewUrl("");
                setStatus({ text: "Building and publishing this flow… usually 10–30 seconds.", spin: true });
                const r = await fetch("/__cd/shares", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ flowId: flow!.id }),
                });
                const j = await r.json();
                if (!r.ok) throw Error(j.error);
                setNewUrl(j.url);
                setStatus({ text: "Link ready. Anyone with it can view this flow.", spin: false });
                copyUrl(j.url);
                setTimeout(() => urlInputRef.current?.select(), 0);
              })
            }
          >
            Create link for this flow
          </button>
        </div>
        <p id="share-status" role="status" aria-live="polite">
          {status.spin && <span className="spin" />}
          {status.text}
        </p>
        <div id="share-new" hidden={!newUrl}>
          <input
            id="share-url"
            ref={urlInputRef}
            readOnly
            value={newUrl}
            aria-label="Shared link"
            onFocus={(e) => e.currentTarget.select()}
          />
          <button id="share-copy" type="button" onClick={() => copyUrl(newUrl)}>
            Copy link
          </button>
          <a id="share-open" href={newUrl || undefined} target="_blank" rel="noopener">
            <button type="button">Open</button>
          </a>
        </div>
        <details id="share-setup" hidden={!info || info.configured}>
          <summary>Set up Vercel publishing</summary>
          <p>Link a dedicated shared Vercel project once in your terminal.</p>
          <pre id="share-instructions">{info?.setup ?? ""}</pre>
        </details>
        <h3>Shared links</h3>
        <ul id="share-list">
          {!info?.shares.length ? (
            <li>No shared links yet.</li>
          ) : (
            info.shares.map((share) => (
              <li key={share.name}>
                <div className="info">
                  <b title={share.pages?.join("\n") ?? share.page}>{share.flowTitle ?? share.page?.replace("design/pages/", "")}</b>
                  <small title={share.url}>
                    {new Date(share.publishedAt).toLocaleString()} · {share.url}
                  </small>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setNewUrl(share.url);
                    copyUrl(share.url);
                  }}
                >
                  Copy
                </button>
                <a href={share.url} target="_blank" rel="noopener">
                  <button type="button" disabled={busy}>
                    Open
                  </button>
                </a>
                {share.flowId && (
                  <button
                    type="button"
                    disabled={busy || !info?.configured}
                    onClick={() =>
                      run(async () => {
                        setStatus({ text: "Updating shared flow… usually 10–30 seconds.", spin: true });
                        const r = await fetch("/__cd/shares/update", {
                          method: "POST",
                          headers: { "content-type": "application/json" },
                          body: JSON.stringify({ name: share.name }),
                        });
                        const j = await r.json();
                        if (!r.ok) throw Error(j.error);
                        setStatus({ text: "Flow updated. The existing link now serves the latest pages.", spin: false });
                      })
                    }
                  >
                    Update
                  </button>
                )}
                <button
                  type="button"
                  className={`del${armedDel === share.name ? " sure" : ""}`}
                  disabled={busy}
                  onClick={() => {
                    if (armedDel !== share.name) {
                      setArmedDel(share.name);
                      if (armedTimerRef.current) clearTimeout(armedTimerRef.current);
                      armedTimerRef.current = setTimeout(() => setArmedDel(null), 4000);
                      return;
                    }
                    if (armedTimerRef.current) clearTimeout(armedTimerRef.current);
                    setArmedDel(null);
                    run(async () => {
                      setStatus({ text: "Deleting link and redeploying… this can take up to a minute.", spin: true });
                      const r = await fetch("/__cd/shares/delete", {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ name: share.name }),
                      });
                      const j = await r.json();
                      if (!r.ok) throw Error(j.error);
                      if (newUrl === share.url) setNewUrl("");
                      setStatus({ text: "Link deleted. It is now offline.", spin: false });
                    });
                  }}
                >
                  {armedDel === share.name ? "Click again to delete" : "Delete"}
                </button>
              </li>
            ))
          )}
        </ul>
        <p>Anyone with a link can view the pages of that flow and move between them; links to other pages do nothing. Delete a link to take it offline.</p>
        <footer>
          <button id="share-close" type="button" onClick={() => dialogRef.current?.close()}>
            Close
          </button>
        </footer>
      </div>
    </dialog>
  );
}
