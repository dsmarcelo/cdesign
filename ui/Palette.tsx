import { useEffect, useMemo, useRef, useState } from "react";
import { keyLabel, SCOPE_LABELS, SHORTCUTS, type Scope } from "./actions";

export type PaletteItem = {
  id: string;
  group: string;
  label: string;
  /** Where it is: flow, path, state. Searched too, so duplicate names can be told apart. */
  detail?: string;
  keys?: string[];
  disabled?: string;
  run: () => void;
};

export type PaletteView = null | "search" | "shortcuts";

/**
 * Search and the shortcut reference in one modal dialog: being a dialog, it is the topmost surface, so
 * Escape closes only it and the canvas ignores keys behind it.
 */
export function Palette({ view, seq, items, onClose }: { view: PaletteView; seq?: number; items: PaletteItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  /** Runs after the dialog has closed and focus is back, so a command can move it on. */
  const next = useRef<(() => void) | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!view) return void (dialog.open && dialog.close());
    setQuery("");
    setAt(0);
    if (dialog.open) return;
    const origin = document.activeElement as HTMLElement | null;
    dialog.addEventListener("close", () => {
      origin?.focus();
      const run = next.current;
      next.current = null;
      onClose();
      run?.();
    }, { once: true });
    dialog.showModal();
    dialog.querySelector<HTMLElement>(view === "shortcuts" ? ".pal-ref" : "input")?.focus();
  }, [view, seq]);

  const found = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return items.filter((i) => {
      const text = `${i.group} ${i.label} ${i.detail ?? ""}`.toLowerCase();
      return words.every((w) => text.includes(w));
    });
  }, [items, query]);
  const current = Math.min(at, Math.max(0, found.length - 1));

  useEffect(() => {
    ref.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [current, found]);

  const run = (item: PaletteItem | undefined) => {
    if (!item || item.disabled) return;
    next.current = item.run;
    ref.current?.close();
  };
  const keys = (list?: string[]) => list?.map((k) => <kbd key={k}>{keyLabel(k)}</kbd>);

  return (
    <dialog ref={ref} id="palette" aria-label={view === "shortcuts" ? "Keyboard shortcuts" : "Search and commands"}
      onClick={(e) => { if (e.target === e.currentTarget) ref.current?.close(); }}>
      {view === "shortcuts" ? (
        <div className="pal-ref" tabIndex={0} autoFocus>
          {(Object.keys(SCOPE_LABELS) as Scope[]).map((scope) => (
            <section key={scope}>
              <h2>{SCOPE_LABELS[scope]}</h2>
              <dl>
                {SHORTCUTS.filter((s) => s.scope === scope).map((s) => (
                  <div key={s.id}><dt>{s.label}</dt><dd>{keys(s.keys)}</dd></div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      ) : view === "search" ? (
        <>
          <input
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls="pal-list"
            aria-activedescendant={found[current] ? "pal-" + current : undefined}
            aria-label="Search flows, frames, pages, components and commands"
            placeholder="Search flows, frames, pages, components and commands"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setAt(0); }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
              if (step) { e.preventDefault(); setAt((current + step + found.length) % Math.max(1, found.length)); }
              else if (e.key === "Enter") { e.preventDefault(); run(found[current]); }
            }}
          />
          <div id="pal-list" role="listbox" aria-label="Results">
            {found.map((item, i) => (
              <div key={item.id} id={"pal-" + i} role="option" aria-selected={i === current} aria-disabled={!!item.disabled}
                data-item={item.id} onPointerMove={() => setAt(i)} onClick={() => run(item)}>
                <small>{item.group}</small>
                <span>
                  <b>{item.label}</b>
                  {(item.disabled || item.detail) && <em>{item.disabled || item.detail}</em>}
                </span>
                {keys(item.keys)}
              </div>
            ))}
          </div>
          {!found.length && <p role="status">Nothing matches.</p>}
        </>
      ) : null}
    </dialog>
  );
}
