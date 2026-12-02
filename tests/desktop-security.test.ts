import { describe, expect, test } from "bun:test";
import { startControlServer } from "../electron/control";
import { guardNavigation, isTrustedSender, isTrustedUrl, isWebUrl } from "../electron/security";

const PORT = 4747;

describe("isTrustedUrl", () => {
  test.each([
    "http://localhost:4747/",
    "http://localhost:4747/#flow:main",
    "http://my-app.localhost:4747/page.tsx#state",
    "http://a.localhost:4747",
  ])("accepts %s", (url) => expect(isTrustedUrl(url, PORT)).toBe(true));

  test.each([
    "http://localhost:4748/",
    "http://localhost/",
    "http://127.0.0.1:4747/",
    "http://[::1]:4747/",
    "https://localhost:4747/",
    "http://evil.com:4747/",
    "http://localhost.evil.com:4747/",
    "http://evil.com/.localhost:4747",
    "http://a.b.localhost:4747/",
    "http://-a.localhost:4747/",
    "http://user:pw@localhost:4747/",
    "http://localhost@evil.com:4747/",
    "data:text/html,<p>x</p>",
    "file:///etc/hostname",
    "javascript:alert(1)",
    "blob:http://localhost:4747/uuid",
    "about:blank",
    "not a url",
    "",
  ])("rejects %s", (url) => expect(isTrustedUrl(url, PORT)).toBe(false));

  test("rejects when the daemon port is unknown", () => {
    expect(isTrustedUrl("http://localhost:0/", 0)).toBe(false);
    expect(isTrustedUrl("http://localhost:4747/", Number.NaN)).toBe(false);
  });
});

test("isWebUrl only matches http(s)", () => {
  expect(isWebUrl("https://example.com")).toBe(true);
  expect(isWebUrl("http://example.com")).toBe(true);
  for (const u of ["file:///x", "data:text/plain,x", "javascript:1", "mailto:a@b.c", "nope"]) expect(isWebUrl(u)).toBe(false);
});

describe("isTrustedSender", () => {
  const mainFrame = { url: "http://p.localhost:4747/" };
  const webContents = { mainFrame };
  const win = { isDestroyed: () => false, webContents };
  const ok = { sender: webContents, senderFrame: mainFrame };

  test("accepts the main frame of the main window on a daemon origin", () => {
    expect(isTrustedSender(ok, win, PORT)).toBe(true);
  });
  test("rejects a missing or destroyed window", () => {
    expect(isTrustedSender(ok, null, PORT)).toBe(false);
    expect(isTrustedSender(ok, { ...win, isDestroyed: () => true }, PORT)).toBe(false);
  });
  test("rejects another window's webContents", () => {
    expect(isTrustedSender({ ...ok, sender: { mainFrame } }, win, PORT)).toBe(false);
  });
  test("rejects subframes and detached frames", () => {
    expect(isTrustedSender({ ...ok, senderFrame: { url: mainFrame.url } }, win, PORT)).toBe(false);
    expect(isTrustedSender({ ...ok, senderFrame: null }, win, PORT)).toBe(false);
  });
  test("rejects a main frame on a foreign origin", () => {
    const foreign = { url: "https://evil.com/" };
    const w = { isDestroyed: () => false, webContents: { mainFrame: foreign } };
    expect(isTrustedSender({ sender: w.webContents, senderFrame: foreign }, w, PORT)).toBe(false);
  });
});

type Listener = (event: { url: string; isMainFrame: boolean; preventDefault: () => void }) => void;

function guarded() {
  const listeners = new Map<string, Listener>();
  let windowOpen!: (d: { url: string }) => { action: string; overrideBrowserWindowOptions?: unknown };
  const contents: any = {
    on: (name: string, fn: Listener) => void listeners.set(name, fn),
    setWindowOpenHandler: (h: typeof windowOpen) => void (windowOpen = h),
  };
  const external: string[] = [];
  const childOptions = { autoHideMenuBar: true };
  guardNavigation(contents, () => PORT, (u) => external.push(u), childOptions);
  const navigate = (name: "will-frame-navigate" | "will-redirect", url: string, isMainFrame = true) => {
    let prevented = false;
    listeners.get(name)!({ url, isMainFrame, preventDefault: () => (prevented = true) });
    return prevented;
  };
  return { contents, listeners, external, childOptions, navigate, open: (url: string) => windowOpen({ url }) };
}

describe("guardNavigation", () => {
  test("daemon-origin navigations pass, including subdomain switches and hash routes", () => {
    const g = guarded();
    for (const u of ["http://localhost:4747/", "http://p.localhost:4747/#flow:main", "http://q.localhost:4747/page.html"]) {
      expect(g.navigate("will-frame-navigate", u)).toBe(false);
    }
    expect(g.external).toEqual([]);
  });

  test("foreign main-frame web links are cancelled and sent to the system browser", () => {
    const g = guarded();
    expect(g.navigate("will-frame-navigate", "https://example.com/x")).toBe(true);
    expect(g.external).toEqual(["https://example.com/x"]);
  });

  test("data:, file:, javascript: and mailto: navigations are cancelled without opening anything", () => {
    const g = guarded();
    for (const u of ["data:text/html,hi", "file:///etc/passwd", "javascript:alert(1)", "mailto:a@b.c"]) {
      expect(g.navigate("will-frame-navigate", u)).toBe(true);
    }
    expect(g.external).toEqual([]);
  });

  test("a foreign subframe navigation is cancelled and never opened externally", () => {
    const g = guarded();
    expect(g.navigate("will-frame-navigate", "https://example.com/", false)).toBe(true);
    expect(g.external).toEqual([]);
  });

  test("redirects off the daemon origin are cancelled, on-origin redirects pass", () => {
    const g = guarded();
    expect(g.navigate("will-redirect", "https://example.com/")).toBe(true);
    expect(g.navigate("will-redirect", "http://p.localhost:4747/")).toBe(false);
    expect(g.external).toEqual([]);
  });

  test("window.open: daemon origins open a hardened child, web links go external, everything else is denied", () => {
    const g = guarded();
    expect(g.open("http://p.localhost:4747/")).toEqual({ action: "allow", overrideBrowserWindowOptions: g.childOptions });
    expect(g.open("https://example.org/")).toEqual({ action: "deny" });
    expect(g.open("file:///etc/passwd")).toEqual({ action: "deny" });
    expect(g.open("data:text/html,x")).toEqual({ action: "deny" });
    expect(g.external).toEqual(["https://example.org/"]);
  });

  test("the daemon port is read at navigation time, so a restarted daemon keeps working", () => {
    let port = 4747;
    const listeners = new Map<string, Listener>();
    const contents: any = { on: (n: string, f: Listener) => listeners.set(n, f), setWindowOpenHandler: () => {} };
    guardNavigation(contents, () => port, () => {}, {});
    const check = (url: string) => {
      let prevented = false;
      listeners.get("will-frame-navigate")!({ url, isMainFrame: true, preventDefault: () => (prevented = true) });
      return prevented;
    };
    expect(check("http://localhost:5000/")).toBe(true);
    port = 5000;
    expect(check("http://localhost:5000/")).toBe(false);
  });

  test("windows the app opens are guarded the same way", () => {
    const g = guarded();
    const childListeners = new Map<string, Listener>();
    let childOpen: unknown;
    const child = { webContents: { on: (n: string, f: Listener) => childListeners.set(n, f), setWindowOpenHandler: (h: unknown) => (childOpen = h) } };
    (g.listeners.get("did-create-window") as unknown as (w: unknown) => void)(child);
    expect(childListeners.has("will-frame-navigate")).toBe(true);
    expect(childListeners.has("will-redirect")).toBe(true);
    expect(typeof childOpen).toBe("function");
  });
});

describe("control server", () => {
  const start = async (shown: string[] = []) => {
    const server = await startControlServer({ daemonPort: () => PORT, show: (u) => shown.push(u) });
    const call = (init: { method?: string; path?: string; token?: string | null; host?: string; body?: unknown } = {}) =>
      fetch(`http://127.0.0.1:${server.port}${init.path ?? "/focus"}`, {
        method: init.method ?? "POST",
        headers: {
          ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? server.token}` }),
          ...(init.host ? { host: init.host } : {}),
        },
        body: init.method === "GET" ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body ?? { url: "http://p.localhost:4747/" }),
      });
    return { server, call, shown };
  };

  test("shows a daemon-origin project for an authorized request", async () => {
    const { server, call, shown } = await start();
    try {
      expect((await call()).status).toBe(200);
      expect(shown).toEqual(["http://p.localhost:4747/"]);
    } finally { await server.close(); }
  });

  test("refuses a missing or wrong token, a foreign Host, wrong routes and foreign URLs", async () => {
    const { server, call, shown } = await start();
    try {
      expect((await call({ token: null })).status).toBe(401);
      expect((await call({ token: "x".repeat(48) })).status).toBe(401);
      expect((await call({ host: "evil.com" })).status).toBe(403);
      expect((await call({ path: "/other" })).status).toBe(404);
      expect((await call({ method: "GET" })).status).toBe(404);
      expect((await call({ body: { url: "https://evil.com/" } })).status).toBe(400);
      expect((await call({ body: { url: "file:///etc/passwd" } })).status).toBe(400);
      expect((await call({ body: { url: 5 } })).status).toBe(400);
      expect((await call({ body: "not json" })).status).toBe(400);
      expect(shown).toEqual([]);
    } finally { await server.close(); }
  });
});
