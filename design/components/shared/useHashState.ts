import { useEffect, useState } from "react";

/**
 * Hash-route helper for page states. Format: `#seg/seg=arg`, innermost last
 * (e.g. `#comments`, `#share`, `#files/chat`). Opening a state pushes history
 * so Back closes it; `set(null)` clears the hash.
 */
export function useHashState(): [string[], (next: string | null) => void] {
  const read = () => location.hash.replace(/^#/, "").split("/").filter(Boolean);
  const [segs, setSegs] = useState<string[]>(read);
  useEffect(() => {
    const on = () => setSegs(read());
    addEventListener("hashchange", on);
    addEventListener("popstate", on);
    return () => { removeEventListener("hashchange", on); removeEventListener("popstate", on); };
  }, []);
  const set = (next: string | null) => {
    history.pushState(null, "", next ? `#${next}` : location.pathname + location.search);
    setSegs(read());
  };
  return [segs, set];
}
