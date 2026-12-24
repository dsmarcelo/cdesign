export type IssueElement = { issue: string; file: string; cdId: string; tag: string; text: string };

/**
 * Layout heuristics for a rendered page, evaluated by Chromium over CDP. Keep it independent of module bindings.
 * `elements` names the source element behind an issue, so an agent can go to it without reading every node.
 */
export function pageIssues(doc: Document): { issues: string[]; elements: IssueElement[] } {
  const win = doc.defaultView!, root = doc.documentElement;
  const issues: string[] = [], elements: IssueElement[] = [];
  const add = (issue: string, found: Element[] = []) => {
    issues.push(issue);
    const seen = new Set<string>();
    for (const el of found) {
      const source = el.closest("[data-cd-file][data-cd-id]");
      if (!source) continue;
      const file = source.getAttribute("data-cd-file")!, cdId = source.getAttribute("data-cd-id")!;
      const text = (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 60);
      const key = [file, cdId, text].join("|");
      if (seen.has(key) || seen.size >= 5) continue;
      seen.add(key);
      elements.push({ issue, file, cdId, tag: el.tagName.toLowerCase(), text });
    }
  };
  const style = (el: Element) => win.getComputedStyle(el);
  const parents = (el: Element) => { const out: Element[] = []; for (let p = el.parentElement; p; p = p.parentElement) out.push(p); return out; };

  if (!doc.body.innerText.trim() && !doc.querySelector("img,canvas,svg,video")) add("Empty page");
  if (root.scrollWidth > win.innerWidth + 2) {
    // the outermost elements past the edge; what they contain only follows them
    const wide = Array.from(doc.body.querySelectorAll("*")).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.right + win.scrollX > win.innerWidth + 2 && !parents(el).some((p) => p !== doc.body && p !== root && style(p).overflowX !== "visible");
    });
    add("Horizontal overflow", wide.filter((el) => !wide.includes(el.parentElement!)));
  }
  const broken = Array.from(doc.images).filter((i) => i.complete && i.currentSrc && !i.naturalWidth);
  if (broken.length) add("Broken image", broken);

  const controls = Array.from(doc.querySelectorAll<HTMLElement>("button,a[href],input,select,textarea,[role=button]"))
    .filter((el) => el.getClientRects().length && style(el).visibility === "visible");
  if (!controls.some((el) => el.getBoundingClientRect().top < win.innerHeight)) add("No action above fold");
  const clipped = controls.filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 2 && style(el).overflowX === "hidden");
  if (clipped.length) add("Clipped control", clipped);

  const LAYER = "dialog,[role=dialog],[role=alertdialog],[aria-modal=true],[role=menu],[role=listbox],[popover]";
  const covered = controls.filter((el) => {
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x <= 0 || x >= win.innerWidth || y <= 0 || y >= win.innerHeight) return false;
    const hit = doc.elementFromPoint(x, y);
    // an ancestor answers for a control without pointer events (disabled), and a label for its own input
    if (!hit || el.contains(hit) || hit.contains(el)) return false;
    if ((hit.closest("label") as HTMLLabelElement | null)?.control === el) return false;
    // visually hidden inputs behind a custom control
    if (r.width <= 2 || r.height <= 2 || style(el).opacity === "0" || el.closest("[inert],[aria-hidden=true]")) return false;
    const around = parents(el);
    // scrolled out of its own container: nothing covers it, it is just not in view
    for (const p of around) {
      if (p === root || p === doc.body || style(p).overflow === "visible") continue;
      const b = p.getBoundingClientRect();
      if (x < b.left || x > b.right || y < b.top || y > b.bottom) return false;
    }
    // the layer on top, outside anything that also holds the control
    const above = [hit, ...parents(hit)].filter((p) => !p.contains(el));
    if (above.some((p) => p.matches(LAYER))) return false;
    for (const p of above) {
      const position = style(p).position, b = p.getBoundingClientRect();
      if (position !== "fixed" && position !== "absolute" && position !== "sticky") continue;
      // a backdrop: the page behind an open sheet is meant to be out of reach
      if (position !== "sticky" && b.width * b.height >= win.innerWidth * win.innerHeight * 0.8) return false;
      // content passing under a fixed or sticky bar, which scrolling brings back
      if (position !== "absolute" && [root, ...around].some((s) => s.scrollHeight > s.clientHeight + 2 && (s === root || /auto|scroll/.test(style(s).overflowY)))) return false;
    }
    return true;
  });
  if (covered.length) add("Possibly obscured control", covered);
  return { issues, elements };
}
