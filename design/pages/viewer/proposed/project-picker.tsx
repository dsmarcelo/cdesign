import { Button } from "../../../components/ui/Button";
import { Icon } from "../../../components/ui/Icon";
import { projects } from "../../../components/shared/sample";

/**
 * First screen when no project is open (desktop app launch, or `cdesign app`).
 * Change from the shipped viewer: recent projects with their paths, plus the CLI alternative spelled out.
 */
export default function ProjectPicker() {
  return (
    <div data-theme="dark" className="grid min-h-dvh place-items-center bg-app p-4 text-fg">
      <div className="w-full max-w-md">
        <div className="flex items-center gap-3">
          <span className="grid size-10 place-items-center rounded-[10px] bg-accent text-lg font-bold text-accent-fg">c</span>
          <div><h1 className="type-heading">cdesign</h1><p className="type-body text-muted">Open a project to see its designs.</p></div>
        </div>
        <h2 className="mt-8 type-label text-muted">Recent</h2>
        <ul className="mt-2 divide-y divide-line overflow-hidden rounded-card border border-line bg-surface">
          {projects.map((p) => (
            <li key={p.name}><button type="button" className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-subtle">
              <Icon name="folder" className="text-muted" /><span className="min-w-0 flex-1"><span className="block type-body font-medium">{p.name}</span>
                <span className="block truncate font-mono type-caption text-faint">{p.path}</span></span><Icon name="chevronLeft" size={14} className="rotate-180 text-faint" /></button></li>
          ))}
        </ul>
        <Button variant="primary" size="lg" icon="plus" className="mt-4 w-full">Open folder…</Button>
        <p className="mt-6 text-center type-caption text-muted">Or run <code className="rounded bg-subtle px-1.5 py-0.5 font-mono text-fg">cdesign open</code> in a project folder.</p>
      </div>
    </div>
  );
}
