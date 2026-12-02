export type ReviewNode = {
  id: string;
  file: string;
  cdId: string;
  uses: string[];
  tag: string;
  text: string;
  styles: Record<string, string>;
};

/** Also evaluated by Chromium over CDP. Keep it independent of module bindings. */
export function reviewNodes(doc: Document, describe = false) {
  const counts = new Map<string, number>();
  return Array.from(doc.querySelectorAll("[data-cd-file][data-cd-id]"), (element) => {
    const file = element.getAttribute("data-cd-file")!;
    const cdId = element.getAttribute("data-cd-id")!;
    let uses: string[] = [];
    const raw = element.getAttribute("data-cd-uses");
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) uses = parsed.filter((v): v is string => typeof v === "string");
      } catch {}
    } else {
      for (let p: Element | null = element; p; p = p.parentElement) {
        const use = p.getAttribute("data-cd-use");
        if (use) uses.push(use);
      }
    }
    const text = (element.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 150);
    const identity = [element.getAttribute("id"), element.getAttribute("data-key"), element.getAttribute("name"), text];
    const key = JSON.stringify([file, cdId, uses]);
    const occurrence = (counts.get(key) ?? 0) + 1;
    counts.set(key, occurrence);
    const id = JSON.stringify([file, cdId, uses, occurrence, identity]);
    const styles: Record<string, string> = {};
    if (describe) {
      const css = doc.defaultView?.getComputedStyle(element);
      for (const prop of ["color", "background-color", "border-color", "font-size", "font-weight"])
        styles[prop] = css?.getPropertyValue(prop) ?? "";
    }
    const node: ReviewNode = {
      id, file, cdId, uses, styles,
      tag: element.tagName.toLowerCase(),
      text,
    };
    return { element, node };
  });
}

export type ReviewPick = { frameId: string; elementId?: string; label: string };

export function changeSelection(picks: ReviewPick[], pick: ReviewPick, additive: boolean): ReviewPick[] {
  if (!additive) return [pick];
  const same = picks.findIndex((p) => p.frameId === pick.frameId && p.elementId === pick.elementId);
  if (same >= 0) return picks.filter((_, i) => i !== same);
  if (!pick.elementId) return [...picks.filter((p) => p.frameId !== pick.frameId), pick];
  return picks.some((p) => p.frameId === pick.frameId && !p.elementId) ? picks : [...picks, pick];
}
