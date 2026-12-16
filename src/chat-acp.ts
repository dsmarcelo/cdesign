/**
 * Generic ACP (Agent Client Protocol) provider over stdio NDJSON JSON-RPC 2.0.
 * Drives native-ACP coding agent CLIs such as Antigravity (`agy acp --process-per-session`)
 * with zero extra npm dependencies.
 */
import { readFileSync } from "node:fs";
import {
  MAX_LINE,
  closeProvider,
  probe,
  rec,
  spawnProvider,
  str,
  terminateProvider,
  type Capabilities,
  type Item,
  type ItemKind,
  type ModelInfo,
  type Provider,
  type ProviderSession,
  type StartOptions,
  type TurnImage,
  type TurnSettings,
} from "./chat-providers";
import { listWorkspaceSkills } from "./chat-skills";

export type AcpProviderDef = {
  id: string;
  label: string;
  bin: string;
  args: string[];
  /** Extra args passed when `fullAccess` is true and not `reviewOnly`. */
  fullAccessArgs?: string[];
  /** Extra args passed when `reviewOnly` is true. */
  reviewArgs?: string[];
  /** Subcommand/flags to launch interactive login (e.g. `["acp", "--login"]`). */
  loginArgs?: string[];
  /** Whether the agent reliably supports ACP `session/resume`. */
  resumesSessions?: boolean;
  installHint: string;
  loginHint: string;
};

export type AcpOptionChoice = {
  configId: string;
  current: string;
  values: { id: string; label: string; description?: string }[];
};

export type AcpConfigMap = {
  model?: AcpOptionChoice;
  thought_level?: AcpOptionChoice;
  mode?: AcpOptionChoice;
};

/** Parses ACP `configOptions` (supporting both flat and grouped select options) plus legacy `models`. */
export function parseAcpConfig(raw: unknown): AcpConfigMap {
  const out: AcpConfigMap = {};
  const obj = rec(raw);
  if (!obj) return out;

  if (Array.isArray(obj.configOptions)) {
    for (const entry of obj.configOptions) {
      const opt = rec(entry);
      if (!opt || opt.type !== "select") continue;
      const cat = str(opt.category);
      const configId = str(opt.id);
      if (!configId || (cat !== "model" && cat !== "thought_level" && cat !== "mode")) continue;
      const flat: Record<string, any>[] = [];
      if (Array.isArray(opt.options)) {
        for (const item of opt.options) {
          const r = rec(item);
          if (!r) continue;
          if (Array.isArray(r.options)) {
            for (const sub of r.options) { const s = rec(sub); if (s) flat.push(s); }
          } else {
            flat.push(r);
          }
        }
      }
      const values: { id: string; label: string; description?: string }[] = [];
      for (const v of flat) {
        const id = str(v.value) ?? str(v.id);
        if (!id) continue;
        const label = str(v.name) ?? id;
        const description = str(v.description);
        values.push(description ? { id, label, description } : { id, label });
      }
      out[cat] = { configId, current: str(opt.currentValue) ?? "", values };
    }
  }

  // Fallback for agents that only report legacy `models: { availableModels, currentModelId }`
  if (!out.model) {
    const models = rec(obj.models);
    if (models && Array.isArray(models.availableModels)) {
      const values = models.availableModels
        .map((m) => {
          const r = rec(m);
          const id = str(r?.modelId) ?? str(r?.id);
          return id ? { id, label: str(r?.name) ?? id } : null;
        })
        .filter((v): v is { id: string; label: string } => v !== null);
      if (values.length) {
        out.model = { configId: "model", current: str(models.currentModelId) ?? "", values };
      }
    }
  }

  return out;
}

/** Converts parsed ACP config options into cdesign `Capabilities`. */
export function acpCapabilitiesFromConfig(label: string, cfg: AcpConfigMap): Capabilities {
  const efforts = cfg.thought_level?.values.map((v) => v.id) ?? [];
  const models: ModelInfo[] = (cfg.model?.values ?? []).map((m) => ({
    id: m.id,
    label: m.label,
    ...(efforts.length ? { efforts } : {}),
  }));
  const defModel = cfg.model?.values.find((m) => m.id === cfg.model?.current);
  const defaultLabel = defModel ? `Default (${defModel.label})` : "Default";
  if (!models.length && !efforts.length) {
    return { source: "fallback", note: `${label} did not list its models; only its default can be used.`, models: [], efforts: [], defaultLabel: "Default" };
  }
  return {
    source: "provider",
    note: `Models and thinking levels reported by ${label}.`,
    models,
    efforts,
    defaultLabel,
  };
}

function acpToolKind(rawKind: unknown, title: string): ItemKind {
  const k = str(rawKind)?.toLowerCase() ?? "";
  if (k === "execute" || k === "shell" || k === "command") return "command";
  if (k === "edit" || k === "write" || k === "delete" || k === "move") return "file";
  if (/^(run|exec|bash|shell)\b/i.test(title)) return "command";
  return "tool";
}

function extractToolText(update: Record<string, any>): string {
  const parts: string[] = [];
  if (Array.isArray(update.content)) {
    for (const block of update.content) {
      const b = rec(block);
      if (!b) continue;
      const inner = rec(b.content);
      const t = str(b.text) ?? str(inner?.text);
      if (t) parts.push(t);
    }
  }
  if (!parts.length && update.rawOutput !== undefined) {
    if (typeof update.rawOutput === "string") parts.push(update.rawOutput);
    else {
      try { parts.push(JSON.stringify(update.rawOutput)); } catch { /* ignore */ }
    }
  }
  return parts.join("\n").slice(0, 8000);
}

function pickPermissionOption(options: unknown, allow: boolean): string | null {
  if (!Array.isArray(options)) return null;
  const list = options.map(rec).filter((o): o is Record<string, any> => !!o && !!str(o.optionId));
  if (!list.length) return null;
  if (allow) {
    return (
      list.find((o) => str(o.kind) === "allow_always")?.optionId ??
      list.find((o) => str(o.kind) === "allow_once")?.optionId ??
      list.find((o) => /allow|approve|accept/i.test(str(o.kind) ?? str(o.optionId) ?? ""))?.optionId ??
      list[0].optionId
    );
  }
  return (
    list.find((o) => str(o.kind) === "reject_once")?.optionId ??
    list.find((o) => str(o.kind) === "reject_always")?.optionId ??
    list.find((o) => /reject|deny|cancel/i.test(str(o.kind) ?? str(o.optionId) ?? ""))?.optionId ??
    null
  );
}

export class AcpSession implements ProviderSession {
  sessionId?: string;
  config: AcpConfigMap = {};
  authRequired = false;
  authStatus: { kind: string; label?: string; detail?: string } | null = null;
  imageInput = false;
  resumesSupported = false;

  private proc: ReturnType<typeof Bun.spawn>;
  private nextId = 1;
  private pending = new Map<number, { ok: (v: any) => void; fail: (e: Error & { code?: number }) => void }>();
  private asked = new Map<string, { rpcId: unknown; options: unknown }>();
  private stderr = "";
  private closed = false;
  private fullAccess: boolean;
  private turnSeq = 0;
  private activeTurn = false;
  private stopping = false;
  private msgId: string | null = null;
  private msgText = "";
  private thoughtId: string | null = null;
  private thoughtText = "";
  private itemSeq = 0;
  private tools = new Map<string, { kind: ItemKind; title: string; output: string }>();

  constructor(private def: AcpProviderDef, private o: StartOptions, bin: string) {
    this.fullAccess = o.fullAccess && !o.reviewOnly;
    const args = [...def.args];
    if (o.reviewOnly && def.reviewArgs?.length) args.push(...def.reviewArgs);
    else if (this.fullAccess && def.fullAccessArgs?.length) args.push(...def.fullAccessArgs);

    this.proc = spawnProvider([bin, ...args], o.root);
    this.read(this.proc.stdout as ReadableStream<Uint8Array>).catch(() => {});
    this.drainErr(this.proc.stderr as ReadableStream<Uint8Array>).catch(() => {});
    this.proc.exited.then((code) => {
      const why = `${def.label} stopped unexpectedly (exit code ${code})${this.stderr.trim() ? `: ${this.stderr.trim().slice(-300)}` : ""}`;
      for (const p of this.pending.values()) p.fail(new Error(why));
      this.pending.clear();
      if (!this.closed) o.onExit(why);
    });
  }

  private write(msg: object) {
    try {
      (this.proc.stdin as { write(s: string): unknown }).write(JSON.stringify(msg) + "\n");
      (this.proc.stdin as { flush?(): unknown }).flush?.();
    } catch { /* process exited; exited handler reports it */ }
  }

  private call(method: string, params: object, ms = 30000): Promise<any> {
    const id = this.nextId++;
    return new Promise((ok, fail) => {
      const timer = ms
        ? setTimeout(() => {
            this.pending.delete(id);
            fail(new Error(`${this.def.label} did not answer ${method} within ${ms / 1000}s${this.stderr.trim() ? `: ${this.stderr.trim().slice(-300)}` : ""}`));
          }, ms)
        : null;
      this.pending.set(id, {
        ok: (v) => (timer && clearTimeout(timer), ok(v)),
        fail: (e) => (timer && clearTimeout(timer), fail(e)),
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: object) {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private async drainErr(s: ReadableStream<Uint8Array>) {
    for await (const c of s) this.stderr = (this.stderr + new TextDecoder().decode(c)).slice(-2000);
  }

  private async read(s: ReadableStream<Uint8Array>) {
    const dec = new TextDecoder();
    let buf = "";
    for await (const c of s) {
      buf += dec.decode(c, { stream: true });
      if (buf.length > MAX_LINE && !buf.includes("\n")) {
        this.close();
        this.o.onExit(`${this.def.label} sent an oversized protocol message`);
        return;
      }
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) this.handle(line);
      }
    }
  }

  private handle(line: string) {
    let m: Record<string, any> | null = null;
    try { m = rec(JSON.parse(line)); } catch { /* ignore non-JSON output */ }
    if (!m) return;
    this.o.onActivity?.();

    // Response to one of our JSON-RPC requests
    if (m.id !== undefined && !m.method) {
      const p = this.pending.get(Number(m.id));
      if (!p) return;
      this.pending.delete(Number(m.id));
      if (m.error) {
        const err = Object.assign(
          new Error(str(rec(m.error)?.message) ?? JSON.stringify(m.error)),
          { code: typeof rec(m.error)?.code === "number" ? rec(m.error)!.code : undefined },
        );
        p.fail(err);
      } else {
        p.ok(m.result);
      }
      return;
    }

    const method = str(m.method);
    const params = rec(m.params) ?? {};

    // Agent -> client permission request
    if (m.id !== undefined && method === "session/request_permission") {
      this.handlePermissionRequest(m.id, params);
      return;
    }

    // Auth status notification (pushed by some ACP adapters after initialize)
    if (method === "_auth/status_update") {
      const st = rec(params.authStatus);
      const kind = str(st?.kind);
      if (kind) this.authStatus = { kind, label: str(st?.label), detail: str(st?.detail) };
      return;
    }

    if (method === "session/update") {
      this.handleUpdate(params);
    }
  }

  private handlePermissionRequest(rpcId: unknown, params: Record<string, any>) {
    if (this.o.reviewOnly) {
      this.write({ jsonrpc: "2.0", id: rpcId, result: { outcome: { outcome: "cancelled" } } });
      return;
    }
    if (this.fullAccess) {
      const optionId = pickPermissionOption(params.options, true);
      if (optionId) {
        this.write({ jsonrpc: "2.0", id: rpcId, result: { outcome: { outcome: "selected", optionId } } });
        return;
      }
    }
    const id = String(rpcId);
    const tc = rec(params.toolCall);
    const tool = str(tc?.title) ?? str(tc?.kind) ?? "tool";
    const detail = str(tc?.title) ?? JSON.stringify(tc?.rawInput ?? {}).slice(0, 300);
    this.asked.set(id, { rpcId, options: params.options });
    this.o.onEvent({ type: "approval.requested", approval: { id, tool, detail } });
  }

  private finishThought() {
    if (!this.thoughtId) return;
    this.o.onEvent({ type: "item.completed", item: { id: this.thoughtId, kind: "thinking", text: this.thoughtText } });
    this.thoughtId = null;
    this.thoughtText = "";
  }

  private finishMessage() {
    if (!this.msgId) return;
    this.o.onEvent({ type: "item.completed", item: { id: this.msgId, kind: "message", text: this.msgText } });
    this.msgId = null;
    this.msgText = "";
  }

  private handleUpdate(params: Record<string, any>) {
    const update = rec(params.update);
    if (!update) return;
    const emit = this.o.onEvent;
    const sid = str(params.sessionId);
    const isSubagent = Boolean(sid && this.sessionId && sid !== this.sessionId);
    const kind = str(update.sessionUpdate);

    if (kind === "agent_message_chunk") {
      if (isSubagent) return;
      const text = str(rec(update.content)?.text) ?? "";
      if (!text) return;
      this.finishThought();
      if (!this.msgId) {
        this.msgId = "acp-msg-" + ++this.itemSeq;
        this.msgText = "";
        emit({ type: "item.started", item: { id: this.msgId, kind: "message", text: "" } });
      }
      this.msgText += text;
      emit({ type: "item.delta", itemId: this.msgId, text });
      return;
    }

    if (kind === "agent_thought_chunk") {
      if (isSubagent) return;
      const text = str(rec(update.content)?.text) ?? "";
      if (!text) return;
      if (!this.thoughtId) {
        this.thoughtId = "acp-thought-" + ++this.itemSeq;
        this.thoughtText = "";
        emit({ type: "item.started", item: { id: this.thoughtId, kind: "thinking", text: "" } });
      }
      this.thoughtText += text;
      emit({ type: "item.delta", itemId: this.thoughtId, text });
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = str(update.toolCallId);
      if (!callId) return;
      const itemId = isSubagent ? `sub:${sid}:${callId}` : callId;
      if (!isSubagent) {
        this.finishMessage();
        this.finishThought();
      }
      const prev = this.tools.get(itemId);
      const rawTitle = str(update.title) ?? prev?.title ?? callId;
      const title = isSubagent && !rawTitle.startsWith("[subagent] ") ? `[subagent] ${rawTitle}` : rawTitle;
      const itemKind = prev?.kind ?? acpToolKind(update.kind, rawTitle);
      const status = str(update.status) ?? "inProgress";
      const outText = extractToolText(update);
      const output = outText || prev?.output || "";

      if (!prev) {
        this.tools.set(itemId, { kind: itemKind, title, output });
        emit({ type: "item.started", item: { id: itemId, kind: itemKind, title, output, status: status === "completed" || status === "failed" ? status : "inProgress" } });
      } else {
        prev.title = title;
        if (outText) prev.output = outText;
      }

      if (status === "completed" || status === "failed") {
        emit({ type: "item.completed", item: { id: itemId, kind: itemKind, title, output, status } });
      }
      return;
    }

    if (kind === "config_option_update") {
      const updated = parseAcpConfig(update);
      if (updated.model) this.config.model = updated.model;
      if (updated.thought_level) this.config.thought_level = updated.thought_level;
      if (updated.mode) this.config.mode = updated.mode;
    }
  }

  async handshake(): Promise<void> {
    const res = await this.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "cdesign", version: "1.0.0" },
    }, 20000);
    const caps = rec(rec(res)?.agentCapabilities);
    this.imageInput = rec(caps?.promptCapabilities)?.image === true;
    const sc = rec(caps?.sessionCapabilities) ?? rec(caps?.session_capabilities);
    this.resumesSupported = Boolean(sc?.resume);
  }

  async openSession(): Promise<void> {
    let opened: any = null;
    if (this.o.resume && this.def.resumesSessions && this.resumesSupported) {
      try {
        opened = await this.call("session/resume", {
          sessionId: this.o.resume,
          cwd: this.o.root,
          mcpServers: [],
        }, 30000);
      } catch (e: any) {
        if (e?.code === -32000) { this.authRequired = true; throw e; }
        // Session gone or unresumable: start fresh
      }
    }
    if (!opened) {
      try {
        opened = await this.call("session/new", { cwd: this.o.root, mcpServers: [] }, 30000);
      } catch (e: any) {
        if (e?.code === -32000) this.authRequired = true;
        throw e;
      }
    }
    this.sessionId = str(rec(opened)?.sessionId) ?? this.o.resume;
    this.config = parseAcpConfig(opened);
  }

  async init(): Promise<void> {
    await this.handshake();
    await this.openSession();
    await this.applySettings({ model: this.o.model, effort: this.o.effort });
  }

  private async applySettings(settings: TurnSettings): Promise<void> {
    if (!this.sessionId) return;
    // Set model first because each model can expose a different set of thinking levels.
    if (settings.model && this.config.model && settings.model !== this.config.model.current) {
      const res = await this.call("session/set_config_option", {
        sessionId: this.sessionId,
        configId: this.config.model.configId,
        value: settings.model,
      }, 15000);
      const next = parseAcpConfig(res);
      if (next.model) this.config.model = next.model;
      else this.config.model.current = settings.model;
      if (next.thought_level) this.config.thought_level = next.thought_level;
    }
    if (settings.effort && this.config.thought_level && settings.effort !== this.config.thought_level.current) {
      const res = await this.call("session/set_config_option", {
        sessionId: this.sessionId,
        configId: this.config.thought_level.configId,
        value: settings.effort,
      }, 15000);
      const next = parseAcpConfig(res);
      if (next.thought_level) this.config.thought_level = next.thought_level;
      else this.config.thought_level.current = settings.effort;
    }
  }

  async send(text: string, fullAccess: boolean, settings: TurnSettings, images?: TurnImage[]): Promise<void> {
    if (!this.sessionId) throw new Error(`${this.def.label} session is not ready.`);
    this.fullAccess = fullAccess && !this.o.reviewOnly;
    await this.applySettings(settings);

    const prompt: object[] = [{ type: "text", text }];
    if (images?.length) {
      if (!this.imageInput) throw new Error(`${this.def.label} does not support image attachments.`);
      for (const img of images) {
        prompt.push({
          type: "image",
          data: readFileSync(img.path).toString("base64"),
          mimeType: img.mime,
        });
      }
    }

    this.msgId = null;
    this.msgText = "";
    this.thoughtId = null;
    this.thoughtText = "";
    this.stopping = false;
    this.activeTurn = true;
    const turnId = "acp-" + ++this.turnSeq;
    this.o.onEvent({ type: "turn.started", turnId });

    // `session/prompt` stays pending until the entire turn finishes; send() resolves as soon as it is dispatched.
    void this.call("session/prompt", { sessionId: this.sessionId, prompt }, 0).then(
      (res) => {
        if (!this.activeTurn) return;
        this.activeTurn = false;
        this.finishThought();
        this.finishMessage();
        const stopReason = str(rec(res)?.stopReason);
        const status = this.stopping || stopReason === "cancelled" ? "interrupted" : "completed";
        this.o.onEvent({ type: "turn.completed", status });
      },
      (err: Error) => {
        if (!this.activeTurn) return;
        this.activeTurn = false;
        this.finishThought();
        this.finishMessage();
        const status = this.stopping ? "interrupted" : "failed";
        this.o.onEvent({ type: "turn.completed", status, ...(status === "failed" ? { error: err.message } : {}) });
      },
    );
  }

  respond(id: string, allow: boolean): boolean {
    const a = this.asked.get(id);
    if (!a) return false;
    this.asked.delete(id);
    const optionId = pickPermissionOption(a.options, allow);
    const result = optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } };
    this.write({ jsonrpc: "2.0", id: a.rpcId, result });
    this.o.onEvent({ type: "approval.resolved", id, outcome: allow ? "allowed" : "denied" });
    return true;
  }

  async interrupt(): Promise<void> {
    this.stopping = true;
    for (const [id, a] of [...this.asked]) {
      this.asked.delete(id);
      this.write({ jsonrpc: "2.0", id: a.rpcId, result: { outcome: { outcome: "cancelled" } } });
      this.o.onEvent({ type: "approval.resolved", id, outcome: "cancelled" });
    }
    if (!this.sessionId || !this.activeTurn) return;
    this.notify("session/cancel", { sessionId: this.sessionId });
  }

  close() {
    this.closed = true;
    closeProvider(this.proc);
  }

  terminate() {
    this.closed = true;
    return terminateProvider(this.proc);
  }
}

/** Creates a `Provider` backed by any ACP-compatible CLI. */
export function createAcpProvider(def: AcpProviderDef): Provider {
  let needsLogin = false;
  return {
    id: def.id,
    label: def.label,
    perTurn: true,
    commands: (root) => Promise.resolve(listWorkspaceSkills(root)),
    async capabilities() {
      const none = (note: string): Capabilities => ({ source: "fallback", note, models: [], efforts: [], defaultLabel: "Default" });
      const bin = Bun.which(def.bin);
      if (!bin) return none(`${def.label} is not installed, so its models are unknown.`);
      const s = new AcpSession(def, { root: process.cwd(), fullAccess: true, onEvent() {}, onExit() {} }, bin);
      try {
        await s.handshake();
        if (s.authStatus?.kind === "none") {
          needsLogin = true;
          return none(def.loginHint);
        }
        await s.openSession();
        needsLogin = false;
        return acpCapabilitiesFromConfig(def.label, s.config);
      } catch (e: any) {
        if (s.authRequired || e?.code === -32000 || /not logged in|auth/i.test(String(e?.message ?? ""))) {
          needsLogin = true;
          return none(def.loginHint);
        }
        return none(`${def.label} did not list its models (${(e as Error).message.slice(0, 160)}); only its default can be used.`);
      } finally {
        s.close();
      }
    },
    async discover() {
      const base = { id: def.id, label: def.label };
      const bin = Bun.which(def.bin);
      if (!bin) return { ...base, state: "missing", message: def.installHint };
      let version = "";
      try {
        const v = await probe([bin, "--version"]);
        version = v.out.match(/\d+\.\d+\.\d+/)?.[0] ?? "";
        if (v.code) return { ...base, state: "error", message: `Could not read the ${def.label} version (\`${def.bin} --version\` said: ${v.out.slice(0, 200) || "nothing"}).` };
      } catch (e) {
        return { ...base, state: "error", message: `Could not run ${def.label}: ${(e as Error).message}` };
      }
      if (needsLogin) return { ...base, version: version || undefined, state: "login", message: def.loginHint };
      return { ...base, version: version || undefined, state: "ready", message: `${def.label}${version ? ` ${version}` : ""} ready.` };
    },
    async login() {
      const bin = Bun.which(def.bin);
      if (!bin) return { ok: false, message: def.installHint };
      if (!def.loginArgs?.length) return { ok: false, message: def.loginHint };
      const proc = Bun.spawn([bin, ...def.loginArgs], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } }, 120_000);
      try {
        const [out, err] = await Promise.all([
          new Response(proc.stdout as ReadableStream).text(),
          new Response(proc.stderr as ReadableStream).text(),
        ]);
        const code = await proc.exited;
        const text = (out + "\n" + err).trim();
        const url = text.match(/https?:\/\/\S+/)?.[0];
        if (code === 0) needsLogin = false;
        return code === 0
          ? { ok: true, message: `${def.label} login completed.`, ...(url ? { url } : {}) }
          : { ok: false, message: text.slice(0, 300) || `${def.label} login exited with code ${code}.`, ...(url ? { url } : {}) };
      } finally {
        clearTimeout(timer);
      }
    },
    async start(o) {
      const bin = Bun.which(def.bin);
      if (!bin) throw new Error(`${def.label} CLI not found on PATH.`);
      const s = new AcpSession(def, o, bin);
      o.onSpawn?.(s);
      try {
        await s.init();
        needsLogin = false;
      } catch (e: any) {
        if (s.authRequired || e?.code === -32000) needsLogin = true;
        s.close();
        throw new Error(`${def.label} could not start: ${(e as Error).message}`);
      }
      return s;
    },
  };
}

export const antigravity: Provider = createAcpProvider({
  id: "antigravity",
  label: "Antigravity",
  bin: "agy",
  args: ["acp", "--process-per-session"],
  fullAccessArgs: ["--dangerously-skip-permissions"],
  loginArgs: ["acp", "--login"],
  resumesSessions: true,
  installHint: "Antigravity CLI not found on PATH. Install it (https://antigravity.google), then run `agy acp --login`.",
  loginHint: "Antigravity is not logged in. Click Sign in or run `agy acp --login` in a terminal, then reload.",
});
