// Injected into every previewed page. Pick an element, comment on it.
(() => {
  let mode = null, hover = null, tab = null, picked = null;

  /** Previews are prototypes inside the viewer: a page's "unsaved changes" guard must not ask before the viewer
   * swaps or unloads the frame. This capture listener runs before the page's own (bubble) listeners at the window. */
  addEventListener("beforeunload", (e) => e.stopImmediatePropagation(), true);
  try { Object.defineProperty(window, "onbeforeunload", { configurable: true, get: () => null, set() {} }); } catch {}

  const css = document.createElement("style");
  css.textContent = `
  @media (forced-colors:none){
    :is(.__cd-pop,.__cd-insp),:is(.__cd-pop,.__cd-insp) *{scrollbar-width:thin;scrollbar-color:#737373 transparent}
  }
  @keyframes __cd-review-fade{0%,74%{outline-color:#6366f1}100%{outline-color:transparent}}
  .__cd-review{outline-style:solid!important;outline-width:3px!important;outline-offset:3px!important;outline-color:transparent;animation:__cd-review-fade 1.35s ease-out forwards}
  @media (prefers-reduced-motion:reduce){.__cd-review{animation:__cd-review-fade 1s step-end forwards}}
  .__cd-hl{outline:2px solid #fafafa!important;outline-offset:1px;cursor:crosshair!important}
  .__cd-sel{outline:2px dashed #fafafa!important;outline-offset:2px}
  .__cd-pin{position:absolute;z-index:2147483646;width:22px;height:22px;border-radius:50%;background:#fafafa;color:#000;pointer-events:none;
    font:600 11px/22px system-ui;text-align:center;transform:translate(-50%,-50%);box-shadow:0 1px 4px #0005;pointer-events:none}
  .__cd-pin.q{background:#737373}
  .__cd-pop{box-sizing:border-box;position:absolute;z-index:2147483647;width:300px;background:#000;color:#fafafa;border-radius:12px;padding:10px;border:1px solid #262626;
    font:13px system-ui;box-shadow:0 8px 30px #0006}
  .__cd-pop small{display:block;color:#a3a3a3;margin-bottom:6px;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .__cd-pop p.__cd-err{margin:6px 0 0;color:#fca5a5;font-size:12px}
  .__cd-pin.cluster{width:auto;min-width:22px;padding:0 5px;border-radius:11px}
  .__cd-pop textarea{display:block;width:100%;box-sizing:border-box;field-sizing:content;min-height:0;max-height:calc(3lh + 16px);overflow-y:auto;background:#262626;color:inherit;border:0;border-radius:8px;padding:8px;font:inherit;resize:none}
  .__cd-pop textarea:focus-visible{outline:2px solid #fafafa}
  .__cd-pop button:focus-visible,.__cd-insp :is(button,select,input):focus-visible{outline:2px solid #fafafa;outline-offset:2px}
  .__cd-pop button:active,.__cd-insp button:active:not(:disabled){filter:brightness(.82)}
  .__cd-pop div{display:flex;justify-content:flex-end;gap:6px;margin-top:8px}
  .__cd-pop button{border:0;border-radius:8px;padding:5px 12px;font:inherit;cursor:pointer;background:#404040;color:#fff}
  .__cd-pop button.x{margin-right:auto;background:none;color:#a3a3a3}
  .__cd-pop button.x:hover{background:#262626}
  .__cd-pop button.apply{background:#fafafa;color:#000}
  .__cd-pop{max-width:calc(100vw - 16px)}
  @media (pointer:coarse){.__cd-pop textarea,.__cd-insp :is(input,select,textarea){font-size:16px!important}.__cd-pop button{min-height:36px;padding:0 14px}}
  .__cd-insp{all:initial;box-sizing:border-box;position:fixed;z-index:2147483647;width:320px;max-height:min(560px,calc(100vh - 16px));overflow:auto;background:#000;color:#fafafa;
    border-radius:12px;border:1px solid #262626;font:12px/1.4 system-ui,sans-serif;box-shadow:0 8px 30px #0008;color-scheme:dark}
  .__cd-insp *{box-sizing:border-box;font:inherit;color:inherit;letter-spacing:normal;text-transform:none}
  .__cd-insp header{display:flex;align-items:center;gap:6px;padding:8px 10px;border-bottom:1px solid #262626;cursor:move;user-select:none;position:sticky;top:0;background:#000}
  .__cd-insp header b{font-weight:600;font-family:ui-monospace,Menlo,monospace}
  .__cd-insp header span{flex:1;min-width:0;color:#a3a3a3;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .__cd-insp button{border:0;border-radius:6px;padding:4px 10px;cursor:pointer;background:#404040;color:#fff;margin:0}
  .__cd-insp button.go{background:#fafafa;color:#000} .__cd-insp button:disabled{opacity:.45;cursor:default}
  .__cd-insp button.x{background:none;padding:2px 6px;color:#a3a3a3;font-size:14px;line-height:1}
  .__cd-insp section{padding:8px 10px;border-bottom:1px solid #262626}
  .__cd-insp h4{margin:0 0 6px;font-size:10px;font-weight:600;color:#737373;text-transform:uppercase;letter-spacing:.05em}
  .__cd-insp dl{display:grid;grid-template-columns:76px 1fr;gap:3px 8px;margin:0}
  .__cd-insp dt{color:#a3a3a3} .__cd-insp dd{margin:0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,Menlo,monospace;font-size:11px}
  .__cd-insp .sw{display:inline-block;width:10px;height:10px;border-radius:3px;border:1px solid #fff4;vertical-align:-1px;margin-right:5px}
  .__cd-insp .tk{color:#d4d4d4} .__cd-insp .ok{color:#4ade80} .__cd-insp .bad{color:#f87171}
  .__cd-insp .src-tag{display:inline-block;margin-left:5px;padding:0 4px;border-radius:4px;font-size:9px;line-height:14px;vertical-align:1px;background:#262626;color:#a3a3a3;font-family:system-ui,sans-serif}
  .__cd-insp .src-tag.exp{background:#1e3a5f;color:#93c5fd}
  .__cd-insp .src-tag.inh{background:#2e2640;color:#c4b5fd}
  .__cd-insp .num-row{display:flex;gap:8px;margin-top:6px}
  .__cd-insp .num-row label{flex:1;display:flex;flex-direction:column;gap:4px;color:#a3a3a3;min-width:0}
  .__cd-insp .num-wrap{display:flex;align-items:center;gap:4px}
  .__cd-insp .num-wrap input{flex:1;min-width:0}
  .__cd-insp .num-wrap span{color:#737373;font-size:10px}
  .__cd-insp .tok-link{margin-left:auto;background:none;color:#93c5fd;padding:0 4px;font-size:10px}
  .__cd-insp .tok-link:hover{text-decoration:underline}
  .__cd-insp .sec-head{display:flex;align-items:center;gap:6px;margin-bottom:6px}
  .__cd-insp .sec-head h4{margin:0}
  .__cd-insp input[type=range]{width:100%;accent-color:#fafafa;margin:4px 0 0}
  .__cd-insp .seg{display:flex;gap:2px;background:#262626;border-radius:7px;padding:2px;margin-bottom:8px}
  .__cd-insp .seg button{flex:1;background:none;color:#a3a3a3;padding:3px 0} .__cd-insp .seg button.on{background:#404040;color:#fff}
  .__cd-insp input[type=search],.__cd-insp input[type=text]{width:100%;background:#262626;border:0;border-radius:6px;padding:5px 8px;margin:0 0 8px;outline:none}
  .__cd-insp .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(26px,1fr));gap:5px;max-height:150px;overflow:auto;padding:2px}
  .__cd-insp .grid button{height:26px;padding:0;border-radius:6px;border:1px solid #fff3;position:relative}
  .__cd-insp .grid button.cur::after{content:"";position:absolute;inset:8px;border-radius:50%;background:#fff;box-shadow:0 0 0 1.5px #000a}
  .__cd-insp .grid button.on{outline:2px solid #fafafa;outline-offset:1px}
  .__cd-insp .custom{display:flex;gap:8px;align-items:center} .__cd-insp .custom input[type=color]{width:40px;height:30px;padding:0;border:0;background:none;cursor:pointer}
  .__cd-insp .custom input[type=text]{margin:0;flex:1;font-family:ui-monospace,Menlo,monospace}
  .__cd-insp .note{margin-top:6px;color:#a3a3a3;font-size:11px}
  .__cd-insp .type{display:flex;gap:8px} .__cd-insp .type label{flex:1;display:flex;flex-direction:column;gap:4px;color:#a3a3a3;min-width:0}
  .__cd-insp select,.__cd-insp input[type=number]{width:100%;background:#262626;color:#fafafa;border:0;border-radius:6px;padding:5px 6px;margin:0}
  .__cd-insp .status{padding:8px 10px 0;font-size:11px;color:#a3a3a3} .__cd-insp .status.ok{color:#4ade80} .__cd-insp .status.err{color:#f87171}
  .__cd-insp footer{display:flex;gap:6px;justify-content:flex-end;padding:8px 10px;position:sticky;bottom:0;background:#000}
  .__cd-probe{position:absolute!important;width:0!important;height:0!important;overflow:hidden!important;visibility:hidden!important}`;
  document.head.appendChild(css);

  const target = (e) => e.target.closest?.("[data-cd-id]");
  /** Ctrl/⌘ picks the parent of the element under the pointer. */
  const climb = (el, up) => (up && el?.parentElement?.closest("[data-cd-id]")) || el;
  const selectorOf = (el) => {
    const parts = [];
    for (; el && el.nodeType === 1 && el !== document.body; el = el.parentElement) {
      let s = el.tagName.toLowerCase();
      if (el.id) { parts.unshift(`${s}#${el.id}`); break; }
      const cls = [...el.classList].filter((c) => !c.startsWith("__cd")).slice(0, 2).join(".");
      if (cls) s += "." + cls;
      parts.unshift(s);
    }
    return parts.join(" > ");
  };
  const fileOf = (el) => el.getAttribute("data-cd-file");
  const usesOf = (el) => {
    if (el.hasAttribute("data-cd-uses")) { try { return JSON.parse(el.getAttribute("data-cd-uses")); } catch {} }
    const u = [];
    for (let e = el; e; e = e.parentElement) if (e.hasAttribute?.("data-cd-use")) u.push(e.getAttribute("data-cd-use"));
    return u;
  };
  const clearHl = () => hover?.classList.remove("__cd-hl");
  /** Through the viewer when it is reachable, so its writes stay ordered and Send can wait for them. */
  const post = (selection) => {
    let w = null;
    try { w = window.top !== window && window.top.__cdSelWrite; } catch {}
    return w ? w({ tabId: tab, selection }) : fetch("/__cd/selection", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tabId: tab, selection }) }).catch(() => {});
  };
  const unpick = () => { closeInsp(); picked?.classList.remove("__cd-sel"); picked = null; };
  const highlight = (el) => {
    unpick();
    picked = el;
    el.classList.add("__cd-sel");
  };
  const selectionOf = (el) => {
    const r = el.getBoundingClientRect();
    return { page: decodeURIComponent(location.pathname.replace(/^\/p\//, "")), file: fileOf(el), cdId: el.getAttribute("data-cd-id"), uses: usesOf(el), selector: selectorOf(el), tag: el.tagName.toLowerCase(), text: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 200), size: `${px(r.width)} x ${px(r.height)} px` };
  };
  const pick = (el) => {
    highlight(el);
    parent.postMessage({ cd: "review-pick" }, location.origin);
    parent.postMessage({ cd: "picked" }, "*"); // the other split preview drops its outline
    post(selectionOf(el));
    inspect(el);
  };
  // In Design the parent owns pointer gestures on the canvas, including over this iframe; in Preview (html.__cd-live) the page scrolls itself.
  const onBoard = !!window.frameElement?.closest("#map, #cmp"); // flow frames and the Components sheet
  if (onBoard) {
    const boardCss = document.createElement("style");
    boardCss.textContent = "html:not(.__cd-live),html:not(.__cd-live) body{overflow:hidden!important}*{scrollbar-width:none!important}*::-webkit-scrollbar{display:none!important}.__cd-sel,.__cd-hl{outline:none!important}";
    document.head.appendChild(boardCss);
    document.addEventListener("cd-board-pick", (e) => {
      const el = target(e);
      if (!el) return;
      highlight(el);
      e.detail(selectionOf(el));
    });
    document.addEventListener("cd-board-clear", unpick);
  }
  // after a reload the page is new: redraw the outline for the selection the server still holds
  async function restore() {
    if (onBoard || !tab || picked?.isConnected) return;
    try {
      const { file, selection: s } = await (await fetch("/__cd/page?tab=" + tab)).json();
      if (!s || file !== decodeURIComponent(location.pathname.replace(/^\/p\//, ""))) return;
      const el = [...document.querySelectorAll(`[data-cd-id="${s.cdId}"]`)].find((e) => fileOf(e) === s.file);
      if (el) { (picked = el).classList.add("__cd-sel"); reopen(el); }
    } catch {}
  }

  let under = null;
  const hoverOn = (el) => {
    clearHl();
    hover = el;
    hover?.classList.add("__cd-hl");
  };
  document.addEventListener("mouseover", (e) => {
    if (!mode || e.target.closest(".__cd-pop,.__cd-insp")) return;
    under = target(e);
    hoverOn(climb(under, e.ctrlKey || e.metaKey));
  });
  const reHover = (e) => {
    if (mode && (e.key === "Control" || e.key === "Meta")) hoverOn(climb(under, e.ctrlKey || e.metaKey));
  };
  addEventListener("keydown", reHover);
  addEventListener("keyup", reHover);
  document.addEventListener("click", (e) => {
    if (!mode || e.target.closest(".__cd-pop,.__cd-insp")) return;
    const el = climb(target(e), e.ctrlKey || e.metaKey);
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    if (mode === "select") pick(el);
    else openPop(el);
  }, true);

  async function saveComment(comment) {
    const response = await fetch("/__cd/comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(comment),
    });
    if (!response.ok) throw new Error("Could not save the comment");
    return response.json().catch(() => null);
  }

  /** Anchored near the element (flips above if near viewport bottom); Add saves draft, Apply sends only this comment to chat. */
  function openPop(el) {
    document.querySelector(".__cd-pop")?.remove();
    const pop = document.createElement("div");
    pop.className = "__cd-pop";
    const r = el.getBoundingClientRect();
    const w = Math.min(300, innerWidth - 16);
    pop.style.width = w + "px";
    pop.style.left = scrollX + Math.max(8, Math.min(r.left, innerWidth - w - 8)) + "px";
    const placeAbove = r.bottom + 140 > innerHeight && r.top > 150;
    pop.style.top = scrollY + (placeAbove ? Math.max(8, r.top - 124) : r.bottom + 8) + "px";
    const id = el.getAttribute("data-cd-id");
    const file = fileOf(el);
    const draftKey = `cd-comment-draft:${file}:${id}`;
    const readDraft = () => { try { return sessionStorage.getItem(draftKey) || ""; } catch { return ""; } };
    const writeDraft = (v) => { try { if (v) sessionStorage.setItem(draftKey, v); else sessionStorage.removeItem(draftKey); } catch {} };
    pop.innerHTML = `<small></small><textarea rows="1" aria-label="Comment" placeholder="Comment…"></textarea><p class="__cd-err" role="alert" hidden></p><div><button class="x">Cancel</button><button class="go" title="Save the comment to send later with the others">Add</button><button class="apply" title="Send this comment to the chat now and ask the agent to apply it">Apply</button></div>`;
    const uses = usesOf(el);
    pop.querySelector("small").textContent = `${file}:${id}${uses.length ? " · in " + uses[0] : ""} · ${selectorOf(el)}`;
    document.body.appendChild(pop);
    const ta = pop.querySelector("textarea");
    const err = pop.querySelector(".__cd-err");
    const add = pop.querySelector(".go");
    const apply = pop.querySelector(".apply");
    ta.value = readDraft();
    ta.focus({ preventScroll: true });
    ta.addEventListener("input", () => {
      writeDraft(ta.value);
      if (!err.hidden) { err.hidden = true; err.textContent = ""; }
    });
    const send = async (now) => {
      const trimmed = ta.value.trim();
      if (add.disabled) return;
      if (!trimmed) {
        err.textContent = "Enter a comment.";
        err.hidden = false;
        ta.focus();
        return;
      }
      err.hidden = true;
      add.disabled = apply.disabled = true;
      try {
        const page = location.pathname.startsWith("/p/") ? decodeURIComponent(location.pathname.slice(3)) + location.hash : undefined;
        const tag = el.tagName ? el.tagName.toLowerCase() : undefined;
        const targetText = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120) || undefined;
        const saved = await saveComment({ file, cdId: id, uses, selector: selectorOf(el), text: trimmed, page, tag, targetText });
        writeDraft("");
        if (now && saved?.id && parent !== window) parent.postMessage({ cd: "apply-comment", id: saved.id, text: saved.text }, location.origin);
        pop.remove();
      } catch {
        add.disabled = apply.disabled = false;
        err.textContent = "Could not save the comment. Try again.";
        err.hidden = false;
      }
    };
    pop.querySelector(".x").onclick = () => pop.remove();
    add.onclick = () => send(false);
    apply.onclick = () => send(true);
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(e.shiftKey); }
      if (e.key === "Escape") pop.remove();
    });
  }

  // ---------- Select: inspector + direct style edits (written to the source file; the page then reloads) ----------
  const px = (n) => String(Math.round(n * 10) / 10);
  const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  let opts = null, probe = null, insp = null;
  const loadOpts = async () => (opts ??= await fetch("/__cd/style-options").then((r) => r.json()).catch(() => ({ tailwind: false, colors: [], sizes: [] })));
  const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
  const probeEl = () => { probe ??= Object.assign(document.createElement("i"), { className: "__cd-probe" }); if (!probe.isConnected) document.body.appendChild(probe); return probe; };
  // any CSS color (vars, oklch, named...) -> [r,g,b,a] bytes
  const resolve = (css) => {
    const p = probeEl();
    p.style.color = "";
    p.style.color = css;
    if (!p.style.color) return null;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "#0000";
    ctx.fillStyle = getComputedStyle(p).color;
    ctx.fillRect(0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data];
  };
  const pxOf = (css) => { const p = probeEl(); p.style.fontSize = ""; p.style.fontSize = css; return p.style.fontSize ? parseFloat(getComputedStyle(p).fontSize) : NaN; };
  const hex = (b) => b ? "#" + b.slice(0, b[3] < 255 ? 4 : 3).map((n) => n.toString(16).padStart(2, "0")).join("") : "";
  const lum = (b) => { const [r, g, l] = b.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * l; };
  const dark = () => { const t = document.documentElement.getAttribute("data-theme"); return t ? t === "dark" : matchMedia("(prefers-color-scheme: dark)").matches; };
  // a token's color as the page renders it now (its CSS variable if defined, else its value for the current theme)
  const tokenColors = () => (opts?.colors || []).map((t) => ({ ...t, value: dark() ? t.dark : t.light })).map((t) => ({ ...t, hex: hex(resolve(`var(${t.var}, ${t.value})`) || resolve(t.value)) }));
  const sizeList = () => (opts?.sizes || []).map((t) => ({ ...t, px: pxOf(`var(${t.var}, ${t.value})`) || pxOf(t.value) }));
  const tokenOf = (h, list) => (h ? list.find((t) => t.hex === h)?.name : undefined);
  const sides = (cs, p, suffix = "") => {
    const v = ["top", "right", "bottom", "left"].map((s) => cs.getPropertyValue(`${p}-${s}${suffix}`));
    if (v.every((x) => x === v[0])) return v[0];
    if (v[0] === v[2] && v[1] === v[3]) return `${v[0]} ${v[1]}`;
    return v.join(" ");
  };
  const backdrop = (el) => {
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) { const b = resolve(getComputedStyle(e).backgroundColor); if (b && b[3] > 0) return b; }
    return dark() ? [0, 0, 0, 255] : [255, 255, 255, 255];
  };
  const COLORS = { color: "Text", "background-color": "Background", "border-color": "Border" };
  const LABEL = { ...COLORS, "font-size": "Font size", "font-weight": "Font weight", padding: "Padding", margin: "Margin", "border-radius": "Radius", opacity: "Opacity" };
  const INHERITED_PROPS = new Set(["color", "font-size", "font-weight", "font-family", "line-height"]);
  const WEIGHTS = [[100, "Thin"], [200, "Extra light"], [300, "Light"], [400, "Regular"], [500, "Medium"], [600, "Semibold"], [700, "Bold"], [800, "Extra bold"], [900, "Black"]];
  const REOPEN = "__cd-reopen";
  const ss = { get: (k) => { try { return sessionStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { v == null ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, v); } catch {} } };

  function closeInsp() {
    if (!insp) return;
    if (insp.coalesceTimer) clearTimeout(insp.coalesceTimer);
    for (const [prop, o] of Object.entries(insp.orig)) if (!insp.saved.has(prop)) insp.el.style.setProperty(prop, o.v, o.p);
    insp.obs.disconnect();
    insp.box.remove();
    insp = null;
  }

  /** `again`: state kept across the reload that follows a saved edit */
  async function inspect(el, again) {
    closeInsp();
    const box = document.createElement("div");
    box.className = "__cd-insp";
    box.style.width = Math.min(340, innerWidth - 16) + "px";
    document.body.appendChild(box);
    const cs0 = getComputedStyle(el);
    const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    const bg0 = resolve(cs0.backgroundColor);
    const state = insp = {
      el, box, info: null, orig: {}, saved: new Set(), pending: {}, failed: {}, filter: "",
      status: again?.status ?? null,
      undoId: again?.undoId ?? null,
      redoId: again?.redoId ?? null,
      canUndo: again?.canUndo ?? !!again?.status?.undo,
      canRedo: again?.canRedo ?? !!again?.status?.redo,
      blockedDir: again?.blockedDir ?? null,
      coalesceTimer: 0,
      prop: again?.prop ?? (hasText || !(bg0 && bg0[3]) ? "color" : "background-color"),
      scope: "element", obs: new MutationObserver(() => render()),
    };
    state.obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    const [, info] = await Promise.all([loadOpts(), fetch("/__cd/edit/info", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ file: fileOf(el), cdId: el.getAttribute("data-cd-id"), uses: usesOf(el) }) }).then((r) => r.json()).catch(() => null)]);
    if (insp !== state) return;
    state.info = info;
    if (info?.history && !again) {
      state.undoId = info.history.id ?? null;
      state.redoId = info.history.redoId ?? null;
      state.canUndo = info.history.undo > 0;
      state.canRedo = info.history.redo > 0;
    }
    const pref = ss.get("__cd-scope") || "instance";
    if (info?.instance?.ok && (again?.scope ?? pref) === "instance") state.scope = "instance";
    render();
    if (again?.pos) { box.style.left = again.pos[0] + "px"; box.style.top = again.pos[1] + "px"; } else place();
  }

  function place() {
    const { el, box } = insp, r = el.getBoundingClientRect(), h = box.offsetHeight, w = box.offsetWidth;
    let top = r.bottom + 8;
    if (top + h > innerHeight - 8) top = r.top - h - 8 >= 8 ? r.top - h - 8 : innerHeight - h - 8;
    box.style.top = Math.max(8, top) + "px";
    box.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + "px";
  }

  function preview(prop, value) {
    const { el, orig } = insp;
    if (!(prop in orig)) orig[prop] = { v: el.style.getPropertyValue(prop), p: el.style.getPropertyPriority(prop) };
    el.style.setProperty(prop, value, "important");
  }
  function resetPreviews() {
    const s = insp;
    if (!s) return;
    if (s.coalesceTimer) { clearTimeout(s.coalesceTimer); s.coalesceTimer = 0; }
    for (const prop of Object.keys(s.pending)) {
      if (prop in s.orig && !s.saved.has(prop)) {
        s.el.style.setProperty(prop, s.orig[prop].v, s.orig[prop].p);
        delete s.orig[prop];
      }
      delete s.pending[prop];
    }
    s.status = { kind: "ok", text: "Preview reset.", undo: s.canUndo, redo: s.canRedo };
    render();
  }
  // after a saved edit the file watcher reloads the page: reopen this panel there
  const remember = (s) => ss.set(REOPEN, JSON.stringify({
    file: fileOf(s.el), cdId: s.el.getAttribute("data-cd-id"), prop: s.prop, scope: s.scope,
    status: s.status, undoId: s.undoId, redoId: s.redoId, canUndo: s.canUndo, canRedo: s.canRedo, blockedDir: s.blockedDir,
    pos: [s.box.offsetLeft, s.box.offsetTop], at: Date.now(),
  }));
  function reopen(el) {
    const r = JSON.parse(ss.get(REOPEN) || "null");
    ss.set(REOPEN, null);
    if (r && r.file === fileOf(el) && r.cdId === el.getAttribute("data-cd-id") && Date.now() - r.at < 15000) inspect(el, r);
  }

  /** Coalesce continuous adjustments into one committed edit; updates live preview without stealing focus. */
  function stagePreview(ch, css, label, delay = 450) {
    const s = insp;
    if (!s) return;
    preview(ch.prop, css);
    s.pending[ch.prop] = { ch, css, label };
    const resetBtn = s.box.querySelector(".reset");
    if (resetBtn) resetBtn.disabled = false;
    const stEl = s.box.querySelector(".status");
    if (stEl) { stEl.className = "status"; stEl.textContent = `Previewing ${LABEL[ch.prop].toLowerCase()} → ${label} (Esc or Reset to revert)`; }
    if (s.coalesceTimer) clearTimeout(s.coalesceTimer);
    if (delay > 0) {
      s.coalesceTimer = setTimeout(() => {
        if (insp !== s) return;
        s.coalesceTimer = 0;
        const batch = Object.values(s.pending);
        s.pending = {};
        if (batch.length) commitBatch(batch);
      }, delay);
    }
  }

  /** write one or more coalesced changes to the source as a single history entry */
  async function commitBatch(items) {
    const s = insp;
    if (!s || !items.length) return;
    if (s.coalesceTimer) { clearTimeout(s.coalesceTimer); s.coalesceTimer = 0; }
    for (const item of items) { preview(item.ch.prop, item.css); delete s.pending[item.ch.prop]; }
    const summary = items.length === 1 ? `${LABEL[items[0].ch.prop]} → ${items[0].label}` : `${items.length} properties`;
    s.status = { kind: "busy", text: `Saving ${items.length === 1 ? LABEL[items[0].ch.prop].toLowerCase() : summary}…`, undo: s.canUndo, redo: s.canRedo };
    render();
    const baseHash = s.scope === "instance" ? s.info?.instance?.hash : s.info?.element?.hash;
    const r = await fetch("/__cd/edit", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ file: fileOf(s.el), cdId: s.el.getAttribute("data-cd-id"), uses: usesOf(s.el), scope: s.scope, changes: items.map((x) => x.ch), baseHash }) })
      .then((r) => r.json()).catch((e) => ({ ok: false, reason: String(e) }));
    if (insp !== s) return;
    if (r.ok) {
      for (const item of items) { s.saved.add(item.ch.prop); delete s.failed[item.ch.prop]; }
      if (r.hash) {
        if (s.scope === "instance" && s.info?.instance) s.info.instance.hash = r.hash;
        else if (s.info?.element) s.info.element.hash = r.hash;
      }
      // a no-op save has no step of its own: stay bound to the one this panel already had
      if (r.id) s.undoId = r.id;
      s.redoId = r.redoId ?? null;
      s.canUndo = typeof r.undo === "number" ? r.undo > 0 : !!s.undoId;
      s.canRedo = typeof r.redo === "number" ? r.redo > 0 : false;
      s.blockedDir = null;
      s.status = { kind: "ok", text: `${summary} · saved to ${r.file}`, undo: s.canUndo, redo: s.canRedo };
      remember(s);
    } else if (r.code === "conflict") {
      for (const item of items) {
        if (item.ch.prop in s.orig && !s.saved.has(item.ch.prop)) {
          s.el.style.setProperty(item.ch.prop, s.orig[item.ch.prop].v, s.orig[item.ch.prop].p);
          delete s.orig[item.ch.prop];
        }
      }
      s.status = { kind: "err", text: `Not saved: ${r.reason}`, undo: s.canUndo, redo: s.canRedo };
    } else {
      for (const item of items) s.failed[item.ch.prop] = { ...item.ch, label: item.label };
      s.status = { kind: "err", text: `Not saved: ${r.reason}. Add it as a comment for the agent instead.`, undo: s.canUndo, redo: s.canRedo };
    }
    render();
  }
  const commit = (ch, css, label) => commitBatch([{ ch, css, label }]);

  function render() {
    if (!insp) return;
    const s = insp, { el, box } = s, info = s.info;
    const scroll = box.querySelector(".grid")?.scrollTop ?? 0;
    const cs = getComputedStyle(el), pcs = el.parentElement ? getComputedStyle(el.parentElement) : null;
    const r = el.getBoundingClientRect(), list = tokenColors(), sizes = sizeList();
    const explicitSet = new Set([...(info?.element?.explicit ?? []), ...(s.scope === "instance" ? (info?.instance?.explicit ?? []) : [])]);
    const originOf = (prop) => {
      if (el.style.getPropertyValue(prop) || explicitSet.has(prop)) return "explicit";
      if (INHERITED_PROPS.has(prop) && pcs && cs.getPropertyValue(prop) === pcs.getPropertyValue(prop)) return "inherited";
      return "computed";
    };
    const badge = (prop) => {
      const o = originOf(prop);
      return `<span class="src-tag ${o === "explicit" ? "exp" : o === "inherited" ? "inh" : ""}" title="${o} value">${o}</span>`;
    };
    const colorRow = (prop, css) => {
      const b = resolve(css);
      if (!b || !b[3]) return `<span style="color:#737373">transparent</span>${badge(prop)}`;
      const h = hex(b), t = tokenOf(h, list);
      return `<span class="sw" style="background:${h}"></span>${h}${t ? ` <span class="tk">${esc(t)}</span>` : list.length ? ` <span class="bad" title="Not a design token">off-token</span>` : ""}${badge(prop)}`;
    };

    // Grouped readouts: Layout, Dimensions, Spacing, Typography, Appearance, Border, Effects
    let disp = cs.display;
    if (/flex|grid/.test(disp)) disp += `${disp.includes("flex") ? " " + cs.flexDirection : ""}${cs.gap !== "normal" && cs.gap !== "0px" ? ` · gap ${cs.gap}` : ""}`;
    const layoutRows = [["Display", `${esc(disp)}${badge("display")}`]];
    if (cs.position !== "static") layoutRows.push(["Position", `${esc(cs.position)}${badge("position")}`]);
    if (/flex|grid/.test(cs.display)) layoutRows.push(["Align", `${esc(cs.alignItems)} / ${esc(cs.justifyContent)}`]);
    if (el.children.length) layoutRows.push(["Children", String(el.children.length)]);

    const dimRows = [["Size", `${px(r.width)} × ${px(r.height)} px${badge("width")}`], ["Coords", `x ${px(r.left + scrollX)}, y ${px(r.top + scrollY)}`]];

    const pad = sides(cs, "padding"), mar = sides(cs, "margin");
    const padNum = Math.round(parseFloat(cs.paddingTop) || 0), marNum = Math.round(parseFloat(cs.marginTop) || 0);
    const spacingRows = [["Padding", `${esc(pad)}${badge("padding")}`], ["Margin", `${esc(mar)}${badge("margin")}`]];

    const bw = sides(cs, "border", "-width");
    const radNum = Math.round(parseFloat(cs.borderTopLeftRadius) || 0);
    const borderRows = [["Border", bw !== "0px" ? `${esc(bw)} ${esc(cs.borderTopStyle)}` : "none"], ["Radius", `${esc(cs.borderRadius)}${badge("border-radius")}`]];
    if (bw !== "0px") borderRows.push(["Border color", colorRow("border-color", cs.borderTopColor)]);

    const typeRows = [
      ["Font", `${esc(cs.fontFamily.split(",")[0].replace(/["']/g, ""))}${badge("font-family")}`],
      ["Metrics", `${esc(cs.fontSize)}/${esc(cs.lineHeight)} · ${esc(cs.fontWeight)}${badge("font-size")}`],
    ];

    const appRows = [["Text", colorRow("color", cs.color)], ["Background", colorRow("background-color", cs.backgroundColor)]];
    if ((el.textContent || "").trim()) {
      const fg = resolve(cs.color), bg = backdrop(el);
      if (fg) {
        const a = fg[3] / 255, mix = [0, 1, 2].map((i) => Math.round(fg[i] * a + bg[i] * (1 - a)));
        const [l1, l2] = [lum(mix), lum(bg)].sort((x, y) => y - x), ratio = (l1 + 0.05) / (l2 + 0.05);
        const large = parseFloat(cs.fontSize) >= 24 || (parseFloat(cs.fontSize) >= 18.66 && +cs.fontWeight >= 700);
        const grade = ratio >= (large ? 4.5 : 7) ? "AAA" : ratio >= (large ? 3 : 4.5) ? "AA" : "fails AA";
        appRows.push(["Contrast", `${ratio.toFixed(2)}:1 <span class="${grade === "fails AA" ? "bad" : "ok"}">${grade}${large ? " (large)" : ""}</span>`]);
      }
    }
    const opaNum = Math.round(parseFloat(cs.opacity) * 100) / 100;
    appRows.push(["Opacity", `${opaNum}${badge("opacity")}`]);

    const effectRows = [];
    if (cs.boxShadow && cs.boxShadow !== "none") effectRows.push(["Shadow", esc(cs.boxShadow)]);
    if (cs.filter && cs.filter !== "none") effectRows.push(["Filter", esc(cs.filter)]);
    if (cs.transform && cs.transform !== "none") effectRows.push(["Transform", esc(cs.transform)]);
    if (!effectRows.length) effectRows.push(["Effects", `<span style="color:#737373">none</span>`]);

    // Selection & scope
    const inst = info?.instance;
    const targetFile = inst ? (s.scope === "instance" ? inst.where : info.element.file) : `${fileOf(el)}:${el.getAttribute("data-cd-id")}`;
    const scopeLabel = inst ? (s.scope === "instance" ? `Instance of <${inst.component}>` : `Shared <${inst.component}> (all usages)`) : "Element in page";
    let scopeUi = `<dl><dt>Target</dt><dd title="${esc(targetFile)}">${esc(targetFile)}</dd><dt>Scope</dt><dd>${esc(scopeLabel)}</dd></dl>`;
    if (inst) {
      scopeUi += `<div class="seg" style="margin-top:6px">
        <button data-s="instance" class="${s.scope === "instance" ? "on" : ""}"${inst.ok ? "" : ` disabled title="${esc(inst.reason)}"`}>This instance</button>
        <button data-s="element" class="${s.scope === "element" ? "on" : ""}"${info.element.ok ? "" : ` disabled title="${esc(info.element.reason)}"`}>All ${esc(inst.component)}</button></div>
        <div class="note">${s.scope === "instance" ? `Edits the &lt;${esc(inst.component)}&gt; usage at ${esc(inst.where)}` : `Edits ${esc(info.element.file)}: every ${esc(inst.component)} changes`}${inst.ok ? "" : `<br><span class="bad">This instance only: ${esc(inst.reason)}</span>`}</div>`;
    } else if (info && !info.element.ok) {
      scopeUi += `<div class="note bad">Can't edit this element's code: ${esc(info.element.reason)}. Changes become comments for the agent.</div>`;
    }

    const curHex = hex(resolve(cs.getPropertyValue(s.prop)));
    const curTok = tokenOf(curHex, list);
    let picker;
    if (list.length) {
      const q = s.filter.toLowerCase(), shown = list.filter((t) => !q || `${t.name} ${t.usage}`.toLowerCase().includes(q));
      picker = `${list.length > 12 ? `<input type="search" placeholder="Filter ${list.length} color tokens…" value="${esc(s.filter)}">` : ""}<div class="grid">${shown.map((t) =>
        `<button data-t="${esc(t.name)}" class="${t.hex === curHex ? "cur" : ""}" style="background:var(${esc(t.var)}, ${esc(t.value)})" title="${esc(t.name)} · ${esc(t.value)}${t.usage ? "\n" + esc(t.usage) : ""}"></button>`).join("") || `<small style="color:#737373">No match</small>`}</div>`;
    } else {
      const v = curHex.slice(0, 7) || "#000000";
      picker = `<div class="custom"><input type="color" value="${esc(v)}"><input type="text" value="${esc(curHex)}" spellcheck="false" placeholder="#rrggbb"></div><div class="note">No color tokens in this project: any color.</div>`;
    }

    // typography controls
    const curPx = parseFloat(cs.fontSize), curW = Math.round(+cs.fontWeight / 100) * 100;
    const curSize = sizes.find((t) => Math.abs(t.px - curPx) < 0.25);
    const sizeCtl = sizes.length
      ? `<select class="fs">${curSize ? "" : `<option selected disabled>${px(curPx)}px${opts.tailwind || sizes.length ? " (off-scale)" : ""}</option>`}${sizes.map((t) => `<option value="${esc(t.name)}"${t === curSize ? " selected" : ""}>${esc(t.name)} · ${px(t.px)}px</option>`).join("")}</select>`
      : `<div class="num-wrap"><input class="fs" type="number" min="1" step="1" value="${px(curPx)}"><span>px</span></div>`;
    const weightCtl = `<select class="fw">${WEIGHTS.map(([w, n]) => `<option value="${w}"${w === curW ? " selected" : ""}>${w} · ${n}</option>`).join("")}</select>`;

    const failed = Object.keys(s.failed);
    const hasPending = Object.keys(s.pending).length > 0;
    const st = s.status;
    const canUndo = st ? (st.undo ?? s.canUndo) : s.canUndo;
    const canRedo = st ? (st.redo ?? s.canRedo) : s.canRedo;
    const dl = (rows) => `<dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>`;

    box.innerHTML = `<header><b>&lt;${el.tagName.toLowerCase()}&gt;</b><span></span><button class="x" title="Close (Esc)">✕</button></header>
      <section data-sec="selection"><h4>Selection</h4>${scopeUi}</section>
      <section data-sec="layout"><h4>Layout</h4>${dl(layoutRows)}</section>
      <section data-sec="dimensions"><h4>Dimensions</h4>${dl(dimRows)}</section>
      <section data-sec="spacing"><h4>Spacing</h4>${dl(spacingRows)}
        <div class="num-row">
          <label>Padding <div class="num-wrap"><input class="pad" type="number" min="0" step="1" value="${padNum}" aria-label="Padding"><span>px</span></div></label>
          <label>Margin <div class="num-wrap"><input class="mar" type="number" step="1" value="${marNum}" aria-label="Margin"><span>px</span></div></label>
        </div>
      </section>
      <section data-sec="typography"><div class="sec-head"><h4>Typography${sizes.length && opts.sizes.length ? " · type scale" : ""}</h4>${sizes.length ? `<button type="button" class="tok-link" data-tok-sec="fontSize" data-tok-q="${esc(curSize?.name ?? "")}">Tokens</button>` : ""}</div>${dl(typeRows)}
        <div class="type" style="margin-top:6px"><label>Size ${sizeCtl}</label><label>Weight ${weightCtl}</label></div>
      </section>
      <section data-sec="appearance"><div class="sec-head"><h4>Appearance${list.length ? " · design tokens" : ""}</h4>${list.length ? `<button type="button" class="tok-link" data-tok-sec="color" data-tok-q="${esc(curTok ?? "")}">Tokens</button>` : ""}</div>${dl(appRows)}
        <div class="seg" style="margin-top:6px">${Object.entries(COLORS).map(([p, l]) => `<button data-p="${p}" class="${p === s.prop ? "on" : ""}">${l}</button>`).join("")}</div>${picker}
        <div class="num-row"><label>Opacity <input class="opa-range" type="range" min="0" max="1" step="0.05" value="${opaNum}" aria-label="Opacity"></label><label style="flex:0 0 84px">Value <input class="opa" type="number" min="0" max="1" step="0.05" value="${opaNum}" aria-label="Opacity value"></label></div>
      </section>
      <section data-sec="border"><h4>Border</h4>${dl(borderRows)}
        <div class="num-row"><label>Radius <div class="num-wrap"><input class="rad" type="number" min="0" step="1" value="${radNum}" aria-label="Border radius"><span>px</span></div></label></div>
      </section>
      <section data-sec="effects"><h4>Effects</h4>${dl(effectRows)}</section>
      <div class="status ${st?.kind ?? ""}"></div>
      <footer>
        <button class="reset" type="button"${hasPending ? "" : " disabled"} title="Reset uncommitted preview">Reset</button>
        <button class="undo" type="button"${canUndo ? "" : " disabled"} title="Undo the last saved edit">Undo</button>
        <button class="redo" type="button"${canRedo ? "" : " disabled"} title="Redo the last undone edit">Redo</button>
        ${st?.stale ? `<button class="discard" type="button" title="Forget this step without changing the file">Discard step</button>` : ""}
        <button class="go" type="button"${failed.length ? "" : " disabled"}>Add as comment${failed.length > 1 ? ` (${failed.length})` : ""}</button>
      </footer>`;
    const stNode = box.querySelector(".status");
    if (st) stNode.textContent = st.text;
    else stNode.textContent = "";
    box.querySelector("header span").textContent = `${fileOf(el)}:${el.getAttribute("data-cd-id")}`;
    box.querySelector("header span").title = selectorOf(el);
    const g = box.querySelector(".grid");
    if (g) g.scrollTop = scroll;
    box.querySelector(".x").onclick = () => closeInsp();
    box.querySelector(".reset").onclick = () => resetPreviews();
    box.querySelectorAll(".tok-link").forEach((b) => (b.onclick = () => parent.postMessage({ cd: "tokens", section: b.dataset.tokSec || "", query: b.dataset.tokQ || "" }, "*")));
    box.querySelectorAll("[data-s]").forEach((b) => (b.onclick = () => { s.scope = b.dataset.s; ss.set("__cd-scope", s.scope); render(); }));
    box.querySelectorAll("[data-p]").forEach((b) => (b.onclick = () => { s.prop = b.dataset.p; render(); }));
    box.querySelectorAll(".grid button").forEach((b) => (b.onclick = () => {
      const t = list.find((t) => t.name === b.dataset.t);
      commit({ prop: s.prop, token: t.name, value: t.value }, `var(${t.var}, ${t.value})`, t.name);
    }));
    const f = box.querySelector("input[type=search]");
    if (f) f.oninput = () => { s.filter = f.value; render(); const n = box.querySelector("input[type=search]"); n.focus(); n.setSelectionRange(n.value.length, n.value.length); };
    const cp = box.querySelector("input[type=color]"), tx = box.querySelector(".custom input[type=text]");
    // live preview while dragging; save once when the picker closes
    if (cp) { cp.oninput = () => { stagePreview({ prop: s.prop, value: cp.value }, cp.value, cp.value, 0); if (tx) tx.value = cp.value; }; cp.onchange = () => commit({ prop: s.prop, value: cp.value }, cp.value, cp.value); }
    if (tx) tx.onchange = () => { const v = tx.value.trim(); if (resolve(v)) commit({ prop: s.prop, value: v }, v, v); };

    // Wire numeric inputs with ArrowUp/Down (Shift ×10, Alt ×0.5) + live preview + coalesced commit
    const wireNum = (sel, prop, { min = -Infinity, max = Infinity, step = 1, shift = 10, alt = 0.5, unit = "px" } = {}) => {
      const inp = box.querySelector(sel);
      if (!inp || inp.tagName !== "INPUT") return;
      const fmt = (n) => (unit ? `${Math.round(n * 100) / 100}${unit}` : String(Math.round(n * 100) / 100));
      const apply = (val, delay) => {
        const clamped = Math.max(min, Math.min(max, val));
        if (!Number.isFinite(clamped)) return;
        const v = fmt(clamped);
        stagePreview({ prop, value: v }, v, v, delay);
      };
      inp.addEventListener("keydown", (e) => {
        if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          e.preventDefault();
          const delta = (e.shiftKey ? shift : e.altKey ? alt : step) * (e.key === "ArrowUp" ? 1 : -1);
          const next = Math.max(min, Math.min(max, Math.round(((parseFloat(inp.value) || 0) + delta) * 100) / 100));
          inp.value = String(next);
          apply(next, 450);
        } else if (e.key === "Enter") {
          e.preventDefault();
          const v = parseFloat(inp.value);
          if (Number.isFinite(v)) { const clamped = Math.max(min, Math.min(max, v)); const out = fmt(clamped); commit({ prop, value: out }, out, out); }
        }
      });
      inp.oninput = () => { const v = parseFloat(inp.value); if (Number.isFinite(v)) apply(v, 450); };
    };
    wireNum(".pad", "padding", { min: 0 });
    wireNum(".mar", "margin");
    wireNum(".rad", "border-radius", { min: 0 });
    wireNum(".opa", "opacity", { min: 0, max: 1, step: 0.05, shift: 0.1, alt: 0.01, unit: "" });
    const opaRange = box.querySelector(".opa-range"), opaNumInp = box.querySelector(".opa");
    if (opaRange) {
      opaRange.oninput = () => {
        if (opaNumInp) opaNumInp.value = opaRange.value;
        stagePreview({ prop: "opacity", value: opaRange.value }, opaRange.value, opaRange.value, 0);
      };
      opaRange.onchange = () => commit({ prop: "opacity", value: opaRange.value }, opaRange.value, opaRange.value);
    }

    const fs = box.querySelector(".fs");
    if (fs.tagName === "SELECT") {
      fs.onchange = () => { const t = sizes.find((t) => t.name === fs.value); commit({ prop: "font-size", token: t.name, value: t.value }, `var(${t.var}, ${t.value})`, t.name); };
    } else {
      wireNum(".fs", "font-size", { min: 1 });
    }
    const fw = box.querySelector(".fw");
    fw.onchange = () => commit({ prop: "font-weight", value: fw.value }, fw.value, fw.selectedOptions[0].textContent);

    const historyCall = async (dir, discard = false) => {
      if (s.undoing) return null; // a double click must not report its own first request as a newer edit
      s.undoing = true;
      const want = dir === "undo" ? (s.undoId || null) : (s.redoId || null);
      const path = `/__cd/edit/${dir}${discard ? "/discard" : ""}`;
      const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: want }) }).then((r) => r.json()).catch((e) => ({ ok: false, code: "network", reason: String(e) }));
      s.undoing = false;
      if (insp !== s) return null;
      // follow the server's top entries so the next Undo/Redo targets what is actually there
      if (r.ok) {
        s.undoId = r.id ?? null;
        s.redoId = r.redoId ?? null;
        s.canUndo = r.undo > 0;
        s.canRedo = r.redo > 0;
        s.blockedDir = null;
        if (r.hash) {
          if (s.info?.element?.file === r.file) s.info.element.hash = r.hash;
          if (s.info?.instance?.file === r.file) s.info.instance.hash = r.hash;
        }
      }
      return r;
    };
    const runHistory = async (dir) => {
      const label = dir === "undo" ? "Undo" : "Redo";
      const past = dir === "undo" ? "Undone" : "Redone";
      const r = await historyCall(dir, false);
      if (!r) return;
      if (r.ok) {
        s.status = { kind: "ok", text: r[dir] > 0 ? `${past} in ${r.file}` : `${past} in ${r.file} · nothing left to ${dir}`, undo: r.undo > 0, redo: r.redo > 0 };
        for (const p of Object.keys(s.orig)) s.saved.delete(p);
      } else if (r.code === "empty") {
        if (dir === "undo") s.canUndo = false; else s.canRedo = false;
        s.status = { kind: "err", text: `Nothing to ${dir}`, undo: s.canUndo, redo: s.canRedo };
      } else if (r.code === "stale") {
        if (dir === "undo") s.canUndo = false; else s.canRedo = false;
        s.status = { kind: "err", text: `${label} skipped: a newer edit was made since. Nothing was changed.`, undo: s.canUndo, redo: s.canRedo };
      } else if (r.code === "conflict") {
        s.blockedDir = dir;
        s.status = { kind: "err", text: `${label} blocked: ${r.file} changed since that ${dir === "undo" ? "edit" : "undo"}. Restore it and retry, or discard this step.`, undo: dir === "undo" ? true : s.canUndo, redo: dir === "redo" ? true : s.canRedo, stale: true };
      } else if (r.code === "missing") {
        s.blockedDir = dir;
        s.status = { kind: "err", text: `${label} blocked: ${r.file} is missing. Restore it and retry, or discard this step.`, undo: dir === "undo" ? true : s.canUndo, redo: dir === "redo" ? true : s.canRedo, stale: true };
      } else {
        s.blockedDir = dir;
        s.status = { kind: "err", text: `${label} failed${r.file ? ` in ${r.file}` : ""}: ${r.reason}. Retry, or discard this step.`, undo: dir === "undo" ? true : s.canUndo, redo: dir === "redo" ? true : s.canRedo, stale: !!r.file };
      }
      remember(s); // an external change reloads the page; keep the outcome and its bound step visible
      render();
    };
    box.querySelector(".undo").onclick = () => runHistory("undo");
    box.querySelector(".redo").onclick = () => runHistory("redo");
    const dis = box.querySelector(".discard");
    if (dis) dis.onclick = async () => {
      const dir = s.blockedDir || "undo";
      const r = await historyCall(dir, true);
      if (!r) return;
      s.status = r.ok ? { kind: "ok", text: `Discarded the ${dir} step for ${r.file}${r[dir] ? "" : ` · nothing left to ${dir}`}`, undo: r.undo > 0, redo: r.redo > 0 }
        : r.code === "stale" ? { kind: "err", text: "Discard skipped: a newer edit was made since. Nothing was changed.", undo: false, redo: false }
        : { kind: "err", text: `Nothing to ${dir}`, undo: false, redo: false };
      if (!r.ok && r.code === "stale") { s.canUndo = false; s.canRedo = false; }
      remember(s);
      render();
    };
    box.querySelector(".go").onclick = async () => {
      const parts = failed.map((p) => {
        const c = s.failed[p];
        if (p === "font-weight") return `font weight to ${c.value}`;
        if (p === "font-size") return `font size to ${c.token ? `the \`${c.token}\` size (${c.value})` : c.value}`;
        if (p in COLORS) {
          const t = list.find((t) => t.name === c.token);
          return `${COLORS[p].toLowerCase()} color to ${t ? `token \`${t.name}\` (var(${t.var}))` : c.value}`;
        }
        return `${LABEL[p].toLowerCase()} to ${c.value}`;
      });
      const inst = s.info?.instance;
      const where = inst ? (s.scope === "instance" ? ` on this <${inst.component}> instance only (${inst.where})` : ` on every <${inst.component}>`) : "";
      box.querySelector(".go").disabled = true;
      try {
        const page = location.pathname.startsWith("/p/") ? decodeURIComponent(location.pathname.slice(3)) + location.hash : undefined;
        await saveComment({ file: fileOf(el), cdId: el.getAttribute("data-cd-id"), uses: usesOf(el), selector: selectorOf(el), page, text: `Set the ${parts.join(", and the ")}${where}.` });
        s.failed = {};
        s.status = { kind: "ok", text: "Comment added.", undo: s.canUndo, redo: s.canRedo };
      } catch {
        s.status = { kind: "err", text: "Could not save the comment. Try again.", undo: s.canUndo, redo: s.canRedo };
      }
      render();
    };
    // drag by the header
    box.querySelector("header").onpointerdown = (e) => {
      if (e.target.closest("button")) return;
      const sx = e.clientX - box.offsetLeft, sy = e.clientY - box.offsetTop;
      const mv = (m) => { box.style.left = Math.max(0, Math.min(m.clientX - sx, innerWidth - 40)) + "px"; box.style.top = Math.max(0, Math.min(m.clientY - sy, innerHeight - 30)) + "px"; };
      const up = () => { removeEventListener("pointermove", mv); removeEventListener("pointerup", up); };
      addEventListener("pointermove", mv);
      addEventListener("pointerup", up);
    };
  }
  addEventListener("keydown", (e) => {
    if (e.key === "Escape" && insp) closeInsp();
    // focus is usually inside the preview: let the viewer toggle its sidebar from here too
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "b") { e.preventDefault(); parent.postMessage({ cd: "sidebar" }, "*"); }
    // Ctrl/⌘+K opens the viewer's search, unless the prototype claimed it for its own.
    if (!e.defaultPrevented && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") { e.preventDefault(); parent.postMessage({ cd: "palette" }, "*"); }
  });

  async function pins(provided) {
    const raw = Array.isArray(provided) ? provided : await (await fetch("/__cd/comments")).json();
    const list = raw.filter((c) => c.status !== "done" && !c.detached);
    document.querySelectorAll(".__cd-pin").forEach((p) => p.remove());
    const placed = [];
    let n = 0;
    list.forEach((c) => {
      const els = [...document.querySelectorAll(`[data-cd-id="${c.cdId}"]`)].filter((e) => fileOf(e) === c.file);
      if (!els.length) return;
      n++;
      els.forEach((el) => {
        const r = el.getBoundingClientRect();
        const x = r.right + scrollX - 4;
        const y = r.top + scrollY + 4;
        const near = placed.find((p) => Math.hypot(p.x - x, p.y - y) < 20);
        if (near) {
          near.count++;
          near.pin.classList.add("cluster");
          near.pin.textContent = `${near.first}+${near.count - 1}`;
          near.pin.title = `${near.count} comments here`;
          return;
        }
        const pin = document.createElement("div");
        pin.className = "__cd-pin" + (c.status === "draft" ? "" : " q");
        pin.textContent = String(n);
        pin.style.left = x + "px";
        pin.style.top = y + "px";
        document.body.appendChild(pin);
        placed.push({ x, y, count: 1, first: n, pin });
      });
    });
  }

  let focusTimer = 0;
  addEventListener("message", (e) => {
    if (e.data?.cd === "mode") {
      mode = e.data.mode;
      tab = e.data.tab;
      if (!mode) clearHl();
      if (mode !== "comment") document.querySelector(".__cd-pop")?.remove();
      if (mode !== "select") closeInsp();
    }
    if (e.data?.cd === "clear" && (picked || tab)) { unpick(); post(null); parent.postMessage({ cd: "review-clear" }, location.origin); }
    if (e.data?.cd === "pins") { pins(e.data.list); restore(); }
    if (e.data?.cd === "unpick") unpick();
    if (e.data?.cd === "focus") {
      const el = [...document.querySelectorAll(`[data-cd-id="${CSS.escape(String(e.data.cdId))}"]`)].find((n) => fileOf(n) === e.data.file);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
        clearHl();
        el.classList.add("__cd-hl");
        clearTimeout(focusTimer);
        focusTimer = setTimeout(() => el.classList.remove("__cd-hl"), 1500);
      }
    }
  });
  const inViewer = (() => {
    try { return window.parent === window.top && window.parent !== window && typeof window.parent.__cdSelWrite === "function"; }
    catch { return false; }
  })();
  if (!inViewer) addEventListener("load", () => pins());
  if (!onBoard) {
    addEventListener("hashchange", () => parent.postMessage({ cd: "hash", hash: location.hash }, "*"));
  }
})();
