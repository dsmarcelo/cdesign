import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromePath, cli } from "./viewer-harness";

test.skipIf(!chromePath())("run returns screenshots as images, failures as errors, and --height and --out are honoured", async () => {
  const root = mkdtempSync(join(tmpdir(), "cdesign-agent-shot-")), home = join(root, ".home");
  mkdirSync(join(root, "design/pages"), { recursive: true });
  writeFileSync(join(root, "design/design-system.md"), "# Shop");
  writeFileSync(join(root, "design/pages/tall.tsx"), 'document.body.style.margin = "0"; export default () => <main style={{ height: "100vh" }}>Full height</main>;');
  const env = { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" };
  const daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], { env, stdout: "ignore", stderr: "ignore" });
  const client = new Client({ name: "agent-test", version: "1" });
  try {
    for (let n = 0; n < 150 && !existsSync(join(home, "daemon.json")); n++) await Bun.sleep(50);
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], cwd: root, env: { CDESIGN_HOME: home }, stderr: "ignore" }));
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      return { error: !!r.isError, blocks: r.content as { type: string; text?: string; data?: string }[] };
    };
    const out = join(root, "sheet.png");
    const viaRun = await call("run", { args: `shot design/pages/tall.tsx --width 390 --height 700 --out ${out}` });
    expect(viaRun.error, viaRun.blocks[0].text).toBe(false);
    expect(viaRun.blocks[0].type).toBe("image");
    expect(viaRun.blocks[1].text).toContain("390x700 image/png");
    expect(readFileSync(out).subarray(1, 4).toString()).toBe("PNG");
    expect((await call("screenshot", { page: "design/pages/tall.tsx", width: 390, height: 640 })).blocks[1].text).toContain("390x640");
    expect(await call("run", { args: "shot design/pages/none.tsx" })).toMatchObject({ error: true });
    expect(await call("resolve", { ids: ["nope"] })).toMatchObject({ error: true });
    expect(await call("flows", { action: "add", id: "none", page: "design/pages/tall.tsx" })).toMatchObject({ error: true });
    // findings are the answer of a check, not a failed call
    writeFileSync(join(root, "design/pages/bad.tsx"), 'import X from "./missing"; export default () => <X />;');
    const check = await call("run", { args: "check" });
    expect(check.error).toBe(false);
    expect(check.blocks[0].text).toContain('Could not resolve: &quot;./missing&quot;');
  } finally {
    await client.close();
    daemon.kill();
    await daemon.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);
