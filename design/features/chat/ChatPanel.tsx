/**
 * Purpose: the sidebar chat with the local agent. Header (chat picker, access mode), thread, composer.
 * Props: state "empty" | "thread" (default) | "working"; draftComments (count attached on Send, default 2); selection (element label or null).
 * Change from the shipped viewer: what will be attached on Send (page, selected element, draft comments) is shown as removable chips
 *   above the input instead of being implicit; the access mode is a labelled badge with its consequence.
 */
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Icon } from "../../components/ui/Icon";

export type ChatPanelProps = { state?: "empty" | "thread" | "working"; draftComments?: number; selection?: string | null };

function Message({ who, children }: { who: "user" | "agent"; children: React.ReactNode }) {
  return who === "user" ? (
    <div className="ml-8 self-end rounded-card rounded-br-[4px] bg-subtle px-3 py-2 type-body">{children}</div>
  ) : (
    <div className="flex gap-2.5 type-body text-fg/90">
      <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-accent text-accent-fg"><Icon name="sparkle" size={12} /></span>
      <div className="min-w-0 space-y-2">{children}</div>
    </div>
  );
}

function Tool({ label, path }: { label: string; path: string }) {
  return (
    <div className="flex items-center gap-2 rounded-control border border-line px-2 py-1.5 type-caption text-muted">
      <Icon name="check" size={12} className="text-ok" /><span>{label}</span><code className="truncate font-mono text-fg/80">{path}</code>
    </div>
  );
}

export function ChatPanel({ state = "thread", draftComments = 2, selection = "button · Nova venda" }: ChatPanelProps) {
  return (
    <section aria-label="Chat" className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 px-3 pb-2">
        <button type="button" className="flex min-w-0 items-center gap-1 rounded-control px-1.5 py-1 hover:bg-subtle">
          <span className="truncate type-title">{state === "empty" ? "New chat" : "Rodapé fixo no mobile"}</span>
          <Icon name="chevronDown" size={14} className="text-muted" />
        </button>
        <div className="ml-auto flex items-center">
          <Button icon="plus" label="New chat" size="sm" />
          <Button icon="terminal" label="Resume in terminal: claude --resume" size="sm" />
        </div>
      </div>
      <div className="flex items-center gap-2 px-3 pb-3 type-caption text-muted">
        <Badge tone="warn">Full access</Badge><span>edits without asking</span>
        <button type="button" className="ml-auto underline-offset-2 hover:text-fg hover:underline">Change</button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto border-t border-line px-3 py-4">
        {state === "empty" ? (
          <div className="m-auto max-w-60 text-center">
            <p className="type-title">Ask for a change</p>
            <p className="mt-1 type-body text-muted">The agent edits this project's files and the canvas reloads. Select an element first to point at it.</p>
            <div className="mt-4 flex flex-col gap-1.5">
              {["Review this flow", "Make the list page responsive", "/impeccable polish"].map((s) => (
                <button key={s} type="button" className="rounded-control border border-line px-3 py-1.5 text-left type-label text-muted hover:bg-subtle hover:text-fg">{s}</button>
              ))}
            </div>
          </div>
        ) : (
          <>
            <Message who="user">Deixa o botão Nova venda fixo no rodapé no mobile.</Message>
            <Message who="agent">
              <p>Movi o botão para uma barra fixa abaixo de 640px, com safe-area, e mantive a posição no header no desktop.</p>
              <Tool label="Edited" path="pages/vendas/lista.tsx" />
              <Tool label="Screenshot" path="lista.tsx --responsive" />
              <p className="text-muted">Resolvi 1 comentário.</p>
            </Message>
            {state === "working" && (
              <Message who="agent"><span className="inline-flex items-center gap-2 text-muted"><span className="size-3 animate-spin rounded-full border-2 border-line-strong border-t-fg" />Editing nova-venda.tsx…</span></Message>
            )}
          </>
        )}
      </div>
      <div className="p-2">
        <div className="rounded-card border border-line-strong bg-app focus-within:border-muted">
          {(selection || draftComments > 0) && (
            <div className="flex flex-wrap gap-1 px-2 pt-2">
              <span className="inline-flex h-6 items-center gap-1 rounded-control bg-subtle px-2 type-caption text-muted"><Icon name="file" size={12} />lista.tsx</span>
              {selection && <span className="inline-flex h-6 items-center gap-1 rounded-control bg-pick/15 px-2 type-caption text-pick"><Icon name="target" size={12} />{selection}<Icon name="x" size={12} /></span>}
              {draftComments > 0 && <span className="inline-flex h-6 items-center gap-1 rounded-control bg-draft/15 px-2 type-caption text-draft"><Icon name="comment" size={12} />{draftComments} comments</span>}
            </div>
          )}
          <textarea rows={2} placeholder="Ask for a change…  / for commands and skills" className="block w-full resize-none bg-transparent px-3 py-2 type-body outline-none placeholder:text-faint" />
          <div className="flex items-center gap-1 px-1.5 pb-1.5">
            <Button icon="paperclip" label="Attach image" size="sm" />
            <button type="button" className="ml-auto flex h-6 items-center gap-1 rounded-control px-2 type-caption text-muted hover:bg-subtle">Opus 5.5 · high<Icon name="chevronDown" size={12} /></button>
            {state === "working"
              ? <Button variant="secondary" size="sm">Stop</Button>
              : <button type="button" aria-label="Send" className="grid size-7 place-items-center rounded-full bg-accent text-accent-fg hover:opacity-90"><Icon name="send" size={14} /></button>}
          </div>
        </div>
      </div>
    </section>
  );
}

export function Preview() {
  return (
    <div className="grid grid-cols-3 gap-4 bg-app p-4">
      {(["empty", "thread", "working"] as const).map((s) => (
        <div key={s} className="flex h-[640px] flex-col rounded-card border border-line bg-surface pt-3"><ChatPanel state={s} selection={s === "empty" ? null : undefined} draftComments={s === "empty" ? 0 : 2} /></div>
      ))}
    </div>
  );
}
