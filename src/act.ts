/** Steps on a rendered page with real mouse and keyboard input, so an agent can try a prototype without a browser of its own. */
export const ARITY = { click: 1, fill: 2, press: 1, hover: 1, wait: 1, expect: 1, gone: 1 } as const;
export type Step = { action: keyof typeof ARITY; target: string; value?: string };
export type ActResult = { trace: string[]; failed?: string };

export const STEP_HELP = "click <target> | fill <field> <text> | press <key> | hover <target> | wait <ms|text> | expect <text> | gone <text>";

/** `click "Buy" fill "Email" a@b.c press Enter` -> steps. */
export function parseSteps(args: string[]): Step[] {
  const steps: Step[] = [];
  for (let i = 0; i < args.length;) {
    const action = args[i++] as Step["action"], arity = Object.hasOwn(ARITY, action) ? ARITY[action] : 0;
    if (!arity) throw new Error(`Unknown step "${action}". Steps: ${STEP_HELP}`);
    if (i + arity > args.length) throw new Error(`"${action}" needs ${arity === 1 ? "a value" : "a field and a text"}. Steps: ${STEP_HELP}`);
    steps.push({ action, target: args[i], ...(arity === 2 ? { value: args[i + 1] } : {}) });
    i += arity;
  }
  if (!steps.length) throw new Error(`Pass at least one step: ${STEP_HELP}`);
  return steps;
}

type Located = { x: number; y: number; label: string; matches: number } | { error: string };

/**
 * Finds what a person would point at: by CSS when the target starts with # . or [, otherwise by the name it shows
 * (label, placeholder, aria-label, text). Evaluated inside the page; keep it independent of module bindings.
 */
export function locate(doc: Document, target: string, field: boolean): Located {
  const win = doc.defaultView!;
  const clean = (s: string | null | undefined) => (s ?? "").trim().replace(/\s+/g, " ");
  const visible = (el: Element) => el.getClientRects().length > 0 && win.getComputedStyle(el).visibility === "visible";
  const names = (el: Element) => {
    const by = el.getAttribute("aria-labelledby")?.split(/\s+/).map((id) => clean(doc.getElementById(id)?.textContent)).join(" ");
    const labels = Array.from((el as HTMLInputElement).labels ?? [], (l) => clean(l.textContent)).join(" ");
    const shown = /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) ? (/^(submit|button|reset)$/.test((el as HTMLInputElement).type) ? (el as HTMLInputElement).value : "") : (el as HTMLElement).innerText;
    // all of them: a placeholder is what the screen shows even when a label names the field
    return [el.getAttribute("aria-label"), by, labels, shown, el.getAttribute("placeholder"), el.getAttribute("title"), el.querySelector("img[alt]")?.getAttribute("alt"), el.getAttribute("name")].map(clean).filter(Boolean);
  };
  const name = (el: Element) => names(el)[0] ?? "";
  const FIELDS = "input:not([type=hidden]),textarea,select,[contenteditable=''],[contenteditable=true]";
  const CONTROLS = "button,a[href],summary,label,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[role=combobox],[tabindex]:not([tabindex='-1'])," + FIELDS;
  const describe = (el: Element) => `<${el.tagName.toLowerCase()}>${name(el) ? ` "${name(el).slice(0, 60)}"` : ""}`;
  const controls = Array.from(doc.querySelectorAll(field ? FIELDS : CONTROLS)).filter(visible);

  let found: Element[];
  if (/^[#.[]/.test(target)) {
    try { found = Array.from(doc.querySelectorAll(target)).filter(visible); }
    catch { return { error: `"${target}" is not a valid CSS selector.` }; }
  } else {
    const want = clean(target).toLowerCase();
    const pick = (list: Element[], of: (el: Element) => string[]) => {
      const exact = list.filter((el) => of(el).some((n) => n.toLowerCase() === want));
      return exact.length ? exact : list.filter((el) => of(el).some((n) => n.toLowerCase().includes(want)));
    };
    found = pick(controls, names);
    // cards and rows with a click handler have no role; take the innermost element showing the text
    if (!found.length && !field) {
      const hits = pick(Array.from(doc.body.querySelectorAll("*")).filter(visible), (el) => [clean((el as HTMLElement).innerText)]);
      found = hits.filter((el) => !hits.some((other) => other !== el && el.contains(other)));
    }
  }
  if (!found.length) {
    const names = [...new Set(controls.map(describe))];
    return { error: `Nothing visible matches "${target}". ${field ? "Fields" : "Controls"} here: ${names.slice(0, 15).join(", ") || "none"}${names.length > 15 ? `, and ${names.length - 15} more` : ""}` };
  }
  let blocked = "";
  for (const el of found) {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = doc.elementFromPoint(x, y);
    const control = (hit?.closest("label") as HTMLLabelElement | null)?.control;
    if ((el as HTMLButtonElement).disabled) blocked ||= `${describe(el)} is disabled.`;
    else if (hit && (el.contains(hit) || control === el || (hit.contains(el) && win.getComputedStyle(el).pointerEvents !== "none"))) {
      (win as any).__cdActTarget = el;
      return { x, y, label: describe(el), matches: found.length };
    } else blocked ||= `${describe(el)} cannot be reached: ${hit ? `${describe(hit)} is on top of it` : "it is outside the screen"}.`;
  }
  return { error: blocked };
}

/** Puts the caret in the located field with its content selected; returns true when it already set the value itself. */
export function prepareField(win: Window, value: string): boolean | string {
  const el = (win as any).__cdActTarget as HTMLInputElement;
  const set = (v: string) => {
    const proto = el.tagName === "SELECT" ? (win as any).HTMLSelectElement : (win as any).HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!.call(el, v); // React tracks the native setter
    for (const type of ["input", "change"]) el.dispatchEvent(new (win as any).Event(type, { bubbles: true }));
    return true;
  };
  if (el.tagName === "SELECT") {
    const options = Array.from((el as unknown as HTMLSelectElement).options);
    const option = options.find((o) => o.value === value || o.text.trim() === value) ?? options.find((o) => o.text.toLowerCase().includes(value.toLowerCase()));
    return option ? set(option.value) : `No option "${value}". Options: ${options.map((o) => o.text.trim()).join(", ")}`;
  }
  if (/^(checkbox|radio|file)$/.test(el.type)) return `A ${el.type} cannot be filled${el.type === "file" ? "" : "; click it instead"}.`;
  // these take a value, not typed characters
  if (/^(date|time|month|week|datetime-local|color|range)$/.test(el.type)) return set(value);
  el.focus();
  if (typeof el.select === "function") el.select();
  else win.getSelection()?.selectAllChildren(el);
  return false;
}

const KEYS: Record<string, [code: number, text?: string]> = {
  Enter: [13, "\r"], Tab: [9], Escape: [27], Backspace: [8], Delete: [46], Space: [32, " "], Home: [36], End: [35], PageUp: [33], PageDown: [34],
  ArrowLeft: [37], ArrowUp: [38], ArrowRight: [39], ArrowDown: [40],
};

type Cmd = (method: string, params?: object) => Promise<any>;
type Ev = (expression: string) => Promise<any>;

/** Runs the steps in order and stops at the first that cannot be done; the page stays as it was then, for the screenshot. */
export async function runSteps(steps: Step[], cmd: Cmd, evaluate: Ev): Promise<ActResult> {
  const trace: string[] = [];
  /** A click may load another page, which takes the running script with it. */
  const ev: Ev = async (expression) => {
    for (let tries = 0; ; tries++) {
      try { return await evaluate(expression); }
      catch (e) { if (tries >= 20 || !/context|navigated|Inspected target/i.test((e as Error).message)) throw e; await Bun.sleep(100); }
    }
  };
  const settle = async () => {
    await Bun.sleep(120);
    await ev(`new Promise((ok) => { const t = Date.now(); const check = () => document.readyState === "complete" && window.__cdReady !== false || Date.now() - t > 8000 ? requestAnimationFrame(() => requestAnimationFrame(ok)) : setTimeout(check, 30); check(); })`);
  };
  const shows = (text: string) => ev(`document.body.innerText.replace(/\\s+/g, " ").toLowerCase().includes(${JSON.stringify(text.trim().replace(/\s+/g, " ").toLowerCase())})`);
  const until = async (text: string, present: boolean, ms: number) => {
    for (const end = Date.now() + ms; ;) {
      if (await shows(text) === present) return true;
      if (Date.now() > end) return false;
      await Bun.sleep(50);
    }
  };
  const mouse = (type: string, at: { x: number; y: number }, more: object = {}) => cmd("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, ...more });
  const find = async (target: string, field = false) => {
    const at = await ev(`(${locate.toString()})(document, ${JSON.stringify(target)}, ${field})`) as Located;
    if ("error" in at) throw new Error(at.error);
    return at;
  };
  const click = async (at: { x: number; y: number }) => {
    await mouse("mouseMoved", at);
    await mouse("mousePressed", at, { button: "left", clickCount: 1 });
    await mouse("mouseReleased", at, { button: "left", clickCount: 1 });
  };
  const key = async (name: string) => {
    const [code, text] = KEYS[name] ?? (name.length === 1 ? [name.toUpperCase().charCodeAt(0), name] : []);
    if (!code) throw new Error(`Unknown key "${name}". Use one character or: ${Object.keys(KEYS).join(", ")}`);
    const params = { key: name === "Space" ? " " : name, code: name.length === 1 ? undefined : name, windowsVirtualKeyCode: code };
    await cmd("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...params, text });
    await cmd("Input.dispatchKeyEvent", { type: "keyUp", ...params });
  };

  for (const [i, { action, target, value }] of steps.entries()) {
    const step = `${i + 1}. ${action} "${target}"${value === undefined ? "" : ` "${value}"`}`;
    try {
      const before = await ev("location.pathname + location.hash") as string;
      let note = "";
      if (action === "click" || action === "hover") {
        const at = await find(target);
        note = at.label + (at.matches > 1 ? ` (first of ${at.matches} matches)` : "");
        if (action === "click") await click(at); else await mouse("mouseMoved", at);
      } else if (action === "fill") {
        const at = await find(target, true);
        note = at.label;
        const done = await ev(`(${prepareField.toString()})(window, ${JSON.stringify(value)})`) as boolean | string;
        if (typeof done === "string") throw new Error(done);
        if (!done) { if (value) await cmd("Input.insertText", { text: value }); else await key("Delete"); }
      } else if (action === "press") await key(target);
      else if (action === "wait" && /^\d+$/.test(target)) await Bun.sleep(Math.min(10_000, +target));
      else {
        const present = action !== "gone";
        if (!await until(target, present, action === "wait" ? 5000 : 2000)) throw new Error(present ? "The page does not show this text." : "The page still shows this text.");
      }
      await settle();
      const crash = await ev(`document.getElementById("__cd-error")?.textContent`);
      if (crash) throw new Error(`The page crashed: ${String(crash).split("\n")[0]}`);
      const after = await ev("location.pathname + location.hash") as string;
      if (after !== before) note += `${note ? " " : ""}-> ${after.split("#")[0] === before.split("#")[0] ? "#" + (after.split("#")[1] ?? "") : after.replace(/^\/p\//, "")}`;
      trace.push(step + (note ? `: ${note}` : ""));
    } catch (e) { return { trace, failed: `${step}: ${(e as Error).message}` }; }
  }
  return { trace };
}
