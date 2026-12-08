import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpSession, acpCapabilitiesFromConfig, parseAcpConfig, type AcpProviderDef } from "../src/chat-acp";
import { clearCachedCapabilities, readCachedCapabilities, writeCachedCapabilities } from "../src/chat-cache";
import { listWorkspaceSkills, mergeSlashCommands, parseSkillFrontmatter } from "../src/chat-skills";
import type { ProviderEvent } from "../src/chat-providers";

const dirs: string[] = [];
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), "cdesign-acp-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("ACP config parsing", () => {
  test("parses flat and grouped configOptions and converts to Capabilities", () => {
    const cfg = parseAcpConfig({
      configOptions: [
        {
          id: "model",
          category: "model",
          type: "select",
          currentValue: "gemini-4-neon",
          options: [
            { group: "Gemini", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-4-carbon", name: "Gemini 4 Carbon" }] },
            { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
          ],
        },
        {
          id: "thought_level",
          category: "thought_level",
          type: "select",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ],
    });
    expect(cfg.model?.values.map((v) => v.id)).toEqual(["gemini-4-neon", "gemini-4-carbon", "claude-opus-5-5"]);
    expect(cfg.thought_level?.values.map((v) => v.id)).toEqual(["low", "high"]);

    const caps = acpCapabilitiesFromConfig("Antigravity", cfg);
    expect(caps.source).toBe("provider");
    expect(caps.defaultLabel).toBe("Default (Gemini 4 Neon)");
    expect(caps.models.length).toBe(3);
    expect(caps.efforts).toEqual(["low", "high"]);
  });

  test("falls back to legacy models object when configOptions is absent", () => {
    const cfg = parseAcpConfig({
      models: {
        currentModelId: "m1",
        availableModels: [{ modelId: "m1", name: "Model One" }],
      },
    });
    expect(cfg.model?.current).toBe("m1");
    expect(cfg.model?.values).toEqual([{ id: "m1", label: "Model One" }]);
  });
});

describe("AcpSession protocol flow (mock ACP stdio agent)", () => {
  function writeMockAgent(dir: string) {
    const script = join(dir, "mock-acp.ts");
    writeFileSync(
      script,
      `
const dec = new TextDecoder();
let buf = "";
let currentModel = "m-default";
let currentEffort = "high";
const send = (obj: unknown) => { process.stdout.write(JSON.stringify(obj) + "\\n"); };
const cfg = () => ([
  { id: "model", category: "model", type: "select", currentValue: currentModel, options: [{ value: "m-default", name: "Model Default" }, { value: "m-fast", name: "Model Fast" }] },
  { id: "thought_level", category: "thought_level", type: "select", currentValue: currentEffort, options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
]);
let permPending: { promptId: number } | null = null;
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true }, sessionCapabilities: { resume: {} } } } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1", configOptions: cfg() } });
    } else if (msg.method === "session/resume") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: cfg() } });
    } else if (msg.method === "session/set_config_option") {
      if (msg.params.configId === "model") currentModel = msg.params.value;
      if (msg.params.configId === "thought_level") currentEffort = msg.params.value;
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: cfg() } });
    } else if (msg.method === "session/prompt") {
      const promptText = msg.params.prompt?.[0]?.text ?? "";
      if (promptText.includes("ASK_PERM")) {
        permPending = { promptId: msg.id };
        send({
          jsonrpc: "2.0",
          id: 99,
          method: "session/request_permission",
          params: {
            sessionId: "sess-1",
            toolCall: { toolCallId: "tc-perm", title: "Run shell" },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
        });
      } else {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "planning..." } } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", kind: "execute", title: "ls -la", status: "in_progress" } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "ok" } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sub-1", update: { sessionUpdate: "tool_call", toolCallId: "tc-sub", kind: "edit", title: "edit button.tsx", status: "completed" } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " + currentModel + "/" + currentEffort } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
    } else if (msg.id === 99 && permPending) {
      const outcome = msg.result?.outcome;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm:" + JSON.stringify(outcome) } } } });
      send({ jsonrpc: "2.0", id: permPending.promptId, result: { stopReason: "end_turn" } });
      permPending = null;
    } else if (msg.method === "session/cancel" && permPending) {
      send({ jsonrpc: "2.0", id: permPending.promptId, result: { stopReason: "cancelled" } });
      permPending = null;
    }
  }
}
`,
    );
    return script;
  }

  test("streams thinking, tools, subagent tools, and message chunks and switches model/effort live", async () => {
    const dir = tempDir();
    const script = writeMockAgent(dir);
    const def: AcpProviderDef = {
      id: "mock",
      label: "Mock",
      bin: process.execPath,
      args: [script],
      resumesSessions: true,
      installHint: "",
      loginHint: "",
    };
    const events: ProviderEvent[] = [];
    let done!: () => void;
    const completed = new Promise<void>((r) => (done = r));
    const session = new AcpSession(
      def,
      {
        root: dir,
        fullAccess: true,
        model: "m-fast",
        effort: "low",
        onEvent: (e) => {
          events.push(e);
          if (e.type === "turn.completed") done();
        },
        onExit() {},
      },
      process.execPath,
    );
    try {
      await session.init();
      expect(session.sessionId).toBe("sess-1");
      await session.send("hi", true, { model: "m-fast", effort: "low" });
      await completed;

      expect(events.some((e) => e.type === "item.started" && e.item.kind === "thinking")).toBe(true);
      expect(events.some((e) => e.type === "item.completed" && e.item.kind === "thinking" && e.item.text === "planning...")).toBe(true);
      expect(events.some((e) => e.type === "item.completed" && e.item.kind === "command" && e.item.title === "ls -la")).toBe(true);
      expect(events.some((e) => e.type === "item.completed" && e.item.kind === "file" && e.item.title === "[subagent] edit button.tsx")).toBe(true);
      expect(events.some((e) => e.type === "item.delta" && e.text === "Hello m-fast/low")).toBe(true);
      expect(events.some((e) => e.type === "item.completed" && e.item.kind === "message" && e.item.text === "Hello m-fast/low")).toBe(true);
      expect(events.at(-1)).toEqual({ type: "turn.completed", status: "completed" });
    } finally {
      session.close();
    }
  });

  test("auto-approves permission requests in fullAccess mode and cancels in reviewOnly mode", async () => {
    const dir = tempDir();
    const script = writeMockAgent(dir);
    const def: AcpProviderDef = {
      id: "mock",
      label: "Mock",
      bin: process.execPath,
      args: [script],
      installHint: "",
      loginHint: "",
    };

    const run = async (reviewOnly: boolean) => {
      const events: ProviderEvent[] = [];
      let done!: () => void;
      const completed = new Promise<void>((r) => (done = r));
      const session = new AcpSession(
        def,
        {
          root: dir,
          fullAccess: true,
          reviewOnly,
          onEvent: (e) => {
            events.push(e);
            if (e.type === "turn.completed") done();
          },
          onExit() {},
        },
        process.execPath,
      );
      try {
        await session.init();
        await session.send("ASK_PERM", true, {});
        await completed;
        return events.filter((e) => e.type === "item.delta").map((e) => e.text).join("");
      } finally {
        session.close();
      }
    };

    expect(await run(false)).toContain('"optionId":"allow_once"');
    expect(await run(true)).toContain('"outcome":"cancelled"');
  });
});

describe("Unified skills discovery", () => {
  test("parses YAML frontmatter and discovers workspace skills without duplicates", () => {
    expect(parseSkillFrontmatter("---\nname: my-skill\ndescription: >\n  Line one\n  line two\n---\n# Body")).toEqual({
      name: "my-skill",
      description: "Line one line two",
    });

    const dir = tempDir();
    const skillA = join(dir, ".agents", "skills", "custom-audit");
    mkdirSync(skillA, { recursive: true });
    writeFileSync(join(skillA, "SKILL.md"), "---\nname: custom-audit\ndescription: Audit custom UI\n---\n");

    const found = listWorkspaceSkills(dir);
    expect(found.some((s) => s.name === "custom-audit" && s.description === "Audit custom UI")).toBe(true);
    expect(found.some((s) => s.name === "cdesign")).toBe(true);

    const merged = mergeSlashCommands(
      [{ name: "compact", description: "Compact context", hint: "", local: true }],
      [
        { name: "compact", description: "duplicate ignored", hint: "", local: false },
        { name: "custom-audit", description: "Audit custom UI", hint: "", local: false },
      ],
    );
    expect(merged.map((c) => c.name)).toEqual(["compact", "custom-audit"]);
    expect(merged[0].local).toBe(true);
  });
});

describe("Disk capabilities cache", () => {
  test("persists valid capabilities, skips empty fallbacks, and tracks freshness", () => {
    const prevHome = process.env.CDESIGN_HOME;
    const home = tempDir();
    process.env.CDESIGN_HOME = home;
    try {
      clearCachedCapabilities();
      expect(readCachedCapabilities("antigravity")).toBeNull();

      writeCachedCapabilities("antigravity", { source: "fallback", note: "failed", models: [], efforts: [], defaultLabel: "Default" });
      expect(readCachedCapabilities("antigravity")).toBeNull();

      writeCachedCapabilities("antigravity", {
        source: "provider",
        note: "ok",
        models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "high"] }],
        efforts: ["low", "high"],
        defaultLabel: "Default (Gemini 4 Neon)",
      });

      const fresh = readCachedCapabilities("antigravity", 60_000);
      expect(fresh?.fresh).toBe(true);
      expect(fresh?.capabilities.models[0].id).toBe("gemini-4-neon");

      const stale = readCachedCapabilities("antigravity", -1);
      expect(stale?.fresh).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env.CDESIGN_HOME;
      else process.env.CDESIGN_HOME = prevHome;
    }
  });
});
