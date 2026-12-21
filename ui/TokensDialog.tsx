import { useEffect, useRef, useState } from "react";
import { openDialog } from "./lib";
import type { TokenEditPreview, TokenQueryResult, TokenRecord, TokenUsageResult } from "../src/tokens";

export type TokensRequest = { seq: number; section?: string; query?: string };

const PAGE_SIZE = 40;

function samplePx(value: string): number {
  const m = value.match(/^([\d.]+)(px|rem|em)?$/);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  return m[2] === "rem" || m[2] === "em" ? Math.round(n * 16) : Math.round(n);
}

/** Searchable visual token browser with incremental loading, usage preview and safe confirmed edits (#47). */
export function TokensDialog({ request, onToast }: { request: TokensRequest; onToast: (t: string, undoable?: boolean) => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [section, setSection] = useState("");
  const [data, setData] = useState<TokenQueryResult | null>(null);
  const [items, setItems] = useState<TokenRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const [selected, setSelected] = useState<TokenRecord | null>(null);
  const [usages, setUsages] = useState<TokenUsageResult | null>(null);
  const [usagesLoading, setUsagesLoading] = useState(false);

  const [editValue, setEditValue] = useState("");
  const [editLight, setEditLight] = useState("");
  const [editDark, setEditDark] = useState("");
  const [editUsage, setEditUsage] = useState("");
  const [preview, setPreview] = useState<Extract<TokenEditPreview, { ok: true }> | null>(null);
  const [editError, setEditError] = useState("");
  const [saving, setSaving] = useState(false);

  const reqId = useRef(0);

  const load = async (q: string, sec: string, offset: number, append: boolean) => {
    const mine = ++reqId.current;
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ q, offset: String(offset), limit: String(PAGE_SIZE) });
      if (sec) params.set("section", sec);
      const r = await fetch("/__cd/tokens?" + params.toString());
      const j = (await r.json()) as TokenQueryResult & { error?: string };
      if (!r.ok) throw new Error(j.error || "Could not load tokens");
      if (reqId.current !== mine) return;
      setData(j);
      setItems((prev) => (append ? [...prev, ...j.items] : j.items));
      if (!append) {
        setSelected((cur) => (cur ? j.items.find((x) => x.section === cur.section && x.name === cur.name) ?? null : null));
      }
    } catch (e) {
      if (reqId.current === mine) setError(String((e as Error)?.message || e));
    } finally {
      if (reqId.current === mine) setLoading(false);
    }
  };

  useEffect(() => {
    if (!request.seq) return;
    const initQ = request.query ?? "";
    const initSec = request.section ?? "";
    setQuery(initQ);
    setSection(initSec);
    setSelected(null);
    setPreview(null);
    setEditError("");
    openDialog(dialogRef.current);
    void load(initQ, initSec, 0, false);
  }, [request.seq]);

  const onSearchChange = (nextQ: string) => {
    setQuery(nextQ);
    void load(nextQ, section, 0, false);
  };

  const onSectionChange = (nextSec: string) => {
    setSection(nextSec);
    void load(query, nextSec, 0, false);
  };

  const selectToken = (tok: TokenRecord) => {
    setSelected(tok);
    setEditValue(tok.value);
    setEditLight(tok.light ?? "");
    setEditDark(tok.dark ?? tok.light ?? "");
    setEditUsage(tok.usage);
    setPreview(null);
    setEditError("");
    setUsages(null);
    setUsagesLoading(true);
    fetch(`/__cd/tokens/usages?section=${encodeURIComponent(tok.section)}&name=${encodeURIComponent(tok.name)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((u: TokenUsageResult | null) => setUsages(u))
      .catch(() => setUsages(null))
      .finally(() => setUsagesLoading(false));
  };

  const buildPayload = () => {
    if (!selected) return null;
    return {
      section: selected.section,
      name: selected.name,
      ...(selected.section === "color" ? { light: editLight, dark: editDark } : { value: editValue }),
      usage: editUsage,
      baseHash: data?.hash ?? undefined,
    };
  };

  const runPreview = async () => {
    const payload = buildPayload();
    if (!payload) return;
    setEditError("");
    setPreview(null);
    try {
      const r = await fetch("/__cd/tokens/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const j = (await r.json()) as TokenEditPreview;
      if (!r.ok || !j.ok) {
        setEditError(!j.ok ? (j as { error: string }).error : "Could not preview changes.");
        return;
      }
      setPreview(j);
    } catch (e) {
      setEditError(String((e as Error)?.message || e));
    }
  };

  const confirmSave = async () => {
    const payload = buildPayload();
    if (!payload || saving) return;
    setSaving(true);
    setEditError("");
    try {
      const r = await fetch("/__cd/tokens/edit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const j = (await r.json()) as { ok: boolean; message?: string; error?: string };
      if (!r.ok || !j.ok) {
        setEditError(j.error || "Could not save token.");
        return;
      }
      setPreview(null);
      onToast(j.message || "Token updated", true);
      await load(query, section, 0, false);
    } catch (e) {
      setEditError(String((e as Error)?.message || e));
    } finally {
      setSaving(false);
    }
  };

  const cancelEdit = () => {
    if (!selected) return;
    setEditValue(selected.value);
    setEditLight(selected.light ?? "");
    setEditDark(selected.dark ?? selected.light ?? "");
    setEditUsage(selected.usage);
    setPreview(null);
    setEditError("");
  };

  const remaining = data ? Math.max(0, data.total - items.length) : 0;

  return (
    <dialog id="tokens-dialog" ref={dialogRef} aria-labelledby="tokens-title">
      <div className="tok-head">
        <div>
          <h2 id="tokens-title">Design tokens</h2>
          <p className="tok-sub">
            {data?.source === "none"
              ? "No token file found. Run cdesign init or add design/tailwind.css."
              : data?.sourceFile
                ? `Source: ${data.sourceFile}${data.generatedFile ? ` (generates ${data.generatedFile}; do not edit generated CSS by hand)` : ""}`
                : "Loading…"}
          </p>
        </div>
        <button id="tokens-close" type="button" onClick={() => dialogRef.current?.close()}>Close</button>
      </div>

      <div className="tok-bar">
        <input
          id="tokens-search"
          type="search"
          value={query}
          placeholder="Search tokens by name, value or usage…"
          aria-label="Search design tokens"
          onChange={(e) => onSearchChange(e.target.value)}
        />
        <div className="tok-secs" role="tablist" aria-label="Token sections">
          <button type="button" role="tab" aria-selected={section === ""} onClick={() => onSectionChange("")}>
            All ({data?.sections.reduce((a, s) => a + s.count, 0) ?? 0})
          </button>
          {(data?.sections ?? []).map((s) => (
            <button key={s.name} type="button" role="tab" aria-selected={section === s.name} onClick={() => onSectionChange(s.name)}>
              {s.name} ({s.count})
            </button>
          ))}
        </div>
      </div>

      {data && data.warnings.length > 0 && (
        <details className="tok-warn" id="tokens-warnings">
          <summary>{data.warnings.length} token warning{data.warnings.length === 1 ? "" : "s"}</summary>
          <ul>
            {data.warnings.slice(0, 20).map((w, i) => <li key={i}>{w}</li>)}
            {data.warnings.length > 20 && <li>… {data.warnings.length - 20} more</li>}
          </ul>
        </details>
      )}

      {error && <p className="setup-error" role="alert">{error}</p>}

      <div className="tok-body">
        <div className="tok-list" role="listbox" aria-label="Matching tokens">
          {!loading && items.length === 0 && <p className="tok-empty">No matching tokens.</p>}
          {items.map((tok) => {
            const active = selected?.section === tok.section && selected?.name === tok.name;
            const pxVal = samplePx(tok.value);
            return (
              <button
                key={`${tok.section}/${tok.name}`}
                type="button"
                role="option"
                aria-selected={active}
                className={`tok-row${active ? " on" : ""}`}
                data-token={`${tok.section}/${tok.name}`}
                onClick={() => selectToken(tok)}
              >
                <div className="tok-vis" aria-hidden="true">
                  {tok.section === "color" ? (
                    <span className="tok-swatches">
                      <span className="tok-sw" style={{ background: tok.light }} title={`Light: ${tok.light}`} />
                      <span className="tok-sw" style={{ background: tok.dark }} title={`Dark: ${tok.dark}`} />
                    </span>
                  ) : tok.section === "type" ? (
                    <span className="tok-spec" style={{ fontSize: tok.type?.fontSize, fontWeight: tok.type?.fontWeight as any, lineHeight: 1.1 }}>Aa</span>
                  ) : (tok.section === "spacing" || tok.section === "size" || tok.section === "radius") && pxVal > 0 ? (
                    <span
                      className="tok-bar-sample"
                      style={{
                        width: Math.max(6, Math.min(48, pxVal)),
                        borderRadius: tok.section === "radius" ? Math.min(24, pxVal) : 3,
                      }}
                    />
                  ) : (
                    <span className="tok-chip">{tok.section}</span>
                  )}
                </div>
                <div className="tok-meta">
                  <b>{tok.name}</b>
                  <code>{tok.varName} · {tok.value}</code>
                  <small className={tok.undocumented ? "tok-undoc" : ""}>
                    {tok.undocumented ? "Undocumented — missing usage description" : tok.usage}
                  </small>
                </div>
                {tok.hasDarkOverride && <span className="tok-badge">dark override</span>}
              </button>
            );
          })}
          {remaining > 0 && (
            <button
              id="tokens-more"
              type="button"
              className="tok-more"
              disabled={loading}
              onClick={() => void load(query, section, items.length, true)}
            >
              Load more ({remaining} remaining)
            </button>
          )}
        </div>

        <aside className="tok-detail" aria-label="Token details">
          {!selected ? (
            <p className="tok-empty">Select a token to inspect theme values, usages and safe edits.</p>
          ) : (
            <>
              <h3>{selected.section}/{selected.name}</h3>
              <p className="tok-code"><code>{selected.varName}</code></p>

              {selected.section === "color" && (
                <div className="tok-compare">
                  <div className="tok-theme-card">
                    <span className="tok-sw-lg" style={{ background: selected.light }} />
                    <b>Light</b>
                    <code>{selected.light}</code>
                  </div>
                  <div className="tok-theme-card">
                    <span className="tok-sw-lg" style={{ background: selected.dark }} />
                    <b>Dark{selected.hasDarkOverride ? " (override)" : " (same)"}</b>
                    <code>{selected.dark}</code>
                  </div>
                </div>
              )}

              {selected.section === "type" && selected.type && (
                <div className="tok-specimen" style={{
                  fontFamily: selected.type.family,
                  fontSize: selected.type.fontSize,
                  lineHeight: selected.type.lineHeight,
                  fontWeight: selected.type.fontWeight as any,
                  letterSpacing: selected.type.letterSpacing,
                }}>
                  The quick brown fox 0123
                </div>
              )}

              <p className={selected.undocumented ? "tok-undoc" : "tok-desc"}>
                {selected.undocumented
                  ? "No usage description yet. Add one so agents and designers know when to pick this token."
                  : selected.usage}
              </p>

              <div className="tok-usages">
                <h4>Usages {usages ? `(${usages.total}${usages.truncated ? "+" : ""})` : ""}</h4>
                {usagesLoading ? (
                  <p className="tok-empty">Scanning design/ files…</p>
                ) : usages ? (
                  <>
                    <p className={`tok-note${usages.incomplete ? " warn" : ""}`}>{usages.note}</p>
                    {usages.matches.length === 0 ? (
                      <p className="tok-empty">No static usages found in design/ pages or components.</p>
                    ) : (
                      <ul>
                        {usages.matches.map((m, i) => (
                          <li key={i}>
                            <b>{m.file}:{m.line}</b>
                            <code>{m.text}</code>
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                ) : null}
              </div>

              {selected.editable ? (
                <div className="tok-edit">
                  <h4>Edit token</h4>
                  {selected.section === "color" ? (
                    <div className="tok-edit-grid">
                      <label>
                        Light
                        <input id="tok-edit-light" type="text" value={editLight} onChange={(e) => { setEditLight(e.target.value); setPreview(null); }} />
                      </label>
                      <label>
                        Dark
                        <input id="tok-edit-dark" type="text" value={editDark} onChange={(e) => { setEditDark(e.target.value); setPreview(null); }} />
                      </label>
                    </div>
                  ) : (
                    <label>
                      Value
                      <input id="tok-edit-value" type="text" value={editValue} onChange={(e) => { setEditValue(e.target.value); setPreview(null); }} />
                    </label>
                  )}
                  <label>
                    Usage description
                    <input id="tok-edit-usage" type="text" value={editUsage} placeholder="When should this token be used?" onChange={(e) => { setEditUsage(e.target.value); setPreview(null); }} />
                  </label>
                  {editError && <p className="setup-error" role="alert">{editError}</p>}
                  {preview && (
                    <div className="tok-preview" id="tokens-preview" role="status">
                      <b>Preview — no files written yet</b>
                      <small>Affected files: {preview.affectedFiles.join(", ")}</small>
                      <div>Before: <code>{preview.before.value}</code>{preview.before.usage ? ` · ${preview.before.usage}` : ""}</div>
                      <div>After: <code>{preview.after.value}</code>{preview.after.usage ? ` · ${preview.after.usage}` : ""}</div>
                    </div>
                  )}
                  <div className="setup-actions">
                    <button id="tok-cancel" type="button" onClick={cancelEdit}>Cancel</button>
                    {!preview ? (
                      <button id="tok-preview-btn" type="button" className="go" onClick={() => void runPreview()}>Preview changes</button>
                    ) : (
                      <button id="tok-confirm-btn" type="button" className="go" disabled={saving} onClick={() => void confirmSave()}>
                        {saving ? "Saving…" : "Confirm & save"}
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <p className="tok-note">Composite type styles are read-only here; edit {data?.sourceFile} directly or use <code>cdesign tokens set</code>.</p>
              )}
            </>
          )}
        </aside>
      </div>
    </dialog>
  );
}
