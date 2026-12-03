/**
 * Purpose: the sidebar Files tab: filter + folder tree of pages, components and previews.
 * Props: files (project-relative paths, default sample), selected (path), query (filter text).
 * Behaviour: folders start open; a filter flattens matches into a list with the folder as a caption.
 */
import { Icon } from "../../components/ui/Icon";
import { files as all } from "../../components/shared/sample";

export type FileTreeProps = { files?: string[]; selected?: string; query?: string };

export function FileTree({ files = all, selected = "pages/vendas/lista.tsx", query = "" }: FileTreeProps) {
  const groups = new Map<string, string[]>();
  for (const f of files.filter((f) => f.includes(query))) {
    const dir = f.slice(0, f.lastIndexOf("/"));
    groups.set(dir, [...(groups.get(dir) ?? []), f]);
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col px-3">
      <label className="flex h-8 items-center gap-2 rounded-control border border-line bg-app px-2 text-muted focus-within:border-muted">
        <Icon name="search" size={14} />
        <input defaultValue={query} placeholder="Find a page or component" aria-label="Filter files" className="min-w-0 flex-1 bg-transparent type-body text-fg outline-none placeholder:text-faint" />
        <kbd className="type-caption text-faint">⌘K</kbd>
      </label>
      <div className="mt-2 flex-1 overflow-y-auto pb-3">
        {[...groups].map(([dir, list]) => (
          <div key={dir} className="mb-1">
            <div className="flex h-7 items-center gap-1.5 px-1 type-label text-muted"><Icon name="chevronDown" size={12} /><Icon name="folder" size={14} />{dir}</div>
            {list.map((f) => {
              const on = f === selected;
              return (
                <button key={f} type="button" aria-current={on || undefined}
                  className={`flex h-7 w-full items-center gap-2 rounded-control pl-7 pr-2 text-left type-body ${on ? "bg-subtle text-fg" : "text-muted hover:bg-subtle hover:text-fg"}`}>
                  <Icon name="file" size={14} className="text-faint" /><span className="truncate">{f.split("/").pop()}</span>
                </button>
              );
            })}
          </div>
        ))}
        {groups.size === 0 && <p className="px-2 py-6 text-center type-body text-muted">No files match “{query}”.</p>}
      </div>
    </div>
  );
}

export function Preview() {
  return (
    <div className="grid grid-cols-3 gap-4 bg-app p-4">
      <div className="flex h-[520px] flex-col rounded-card border border-line bg-surface pt-3"><FileTree /></div>
      <div className="flex h-[520px] flex-col rounded-card border border-line bg-surface pt-3"><FileTree query="vendas" /></div>
      <div className="flex h-[520px] flex-col rounded-card border border-line bg-surface pt-3"><FileTree query="zzz" /></div>
    </div>
  );
}
