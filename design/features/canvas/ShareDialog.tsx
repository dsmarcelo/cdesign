/**
 * Purpose: create a private link to the open screen over the tunnel, and manage existing links.
 * Props: state "ready" (default) | "creating" | "created"; onClose.
 * Accessibility: role="dialog" aria-modal, labelled by its heading; Esc and the backdrop close it.
 */
import { Button } from "../../components/ui/Button";
import { Icon } from "../../components/ui/Icon";

export type ShareDialogProps = { state?: "ready" | "creating" | "created"; onClose?: () => void };

export function ShareDialog({ state = "ready", onClose }: ShareDialogProps) {
  return (
    <div className="fixed inset-0 z-30 grid place-items-center bg-black/60 p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="share-h" onClick={(e) => e.stopPropagation()} className="w-full max-w-md rounded-[14px] border border-line-strong bg-surface p-5 shadow-float">
        <div className="flex items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-full bg-subtle"><Icon name="share" /></span>
          <div className="min-w-0 flex-1"><h2 id="share-h" className="type-heading">Share this screen</h2>
            <p className="mt-0.5 truncate type-body text-muted">pages/vendas/nova-venda.tsx</p></div>
          <Button icon="x" label="Close" onClick={onClose} />
        </div>
        {state === "created" ? (
          <div className="mt-5 rounded-card border border-ok/40 bg-ok/10 p-3">
            <p className="type-label text-ok">Link ready · view only</p>
            <div className="mt-2 flex gap-2"><input readOnly value="https://tough-honeybee.ngrok.app/s/7f3a" className="min-w-0 flex-1 rounded-control border border-line bg-app px-2 font-mono type-caption" /><Button variant="primary">Copy</Button></div>
          </div>
        ) : (
          <p className="mt-5 type-body text-muted">Anyone with the link can view this screen while cdesign and the tunnel are running. They can't see other pages or comment.</p>
        )}
        <h3 className="mt-5 type-label text-muted">Active links</h3>
        <ul className="mt-2 divide-y divide-line rounded-card border border-line">
          {["lista.tsx", "confirmacao.tsx"].map((p) => (
            <li key={p} className="flex items-center gap-2 px-3 py-2"><Icon name="globe" size={14} className="text-muted" />
              <span className="min-w-0 flex-1 truncate type-body">{p}</span><span className="type-caption text-faint">2 views</span><Button size="sm">Revoke</Button></li>
          ))}
        </ul>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>Done</Button>
          {state !== "created" && <Button variant="primary" disabled={state === "creating"}>{state === "creating" ? "Creating…" : "Create link"}</Button>}
        </div>
      </div>
    </div>
  );
}

export function Preview() {
  return <div className="relative h-[620px] bg-app"><ShareDialog state="created" /></div>;
}
