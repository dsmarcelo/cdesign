import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configure } from "../src/project";
import * as tokens from "../src/tokens";
import { chromePath, launchBrowser, makeFixture, startDaemon, until, type Browser, type Daemon } from "./viewer-harness";

const chrome = chromePath();

test.skipIf(!chrome)("browser: visual token browser searches incrementally, previews usages and confirms safe edits (#47)", async () => {
  const f = makeFixture();
  configure(f.root, { tailwind: false }); // tokens.json is the source only without Tailwind
  rmSync(join(f.root, "design/tailwind.css"));
  tokens.init(f.root);
  tokens.set(f.root, "color/brand", { light: "#2563eb", dark: "#60a5fa", usage: "Primary interactive actions" });
  tokens.set(f.root, "type/heading", { size: "24px", line: "32px", weight: "700", usage: "Section titles" });
  for (let i = 0; i < 45; i++) {
    tokens.set(f.root, `spacing/s${i}`, { value: `${4 + i * 2}px`, usage: `Scale step ${i}` });
  }
  mkdirSync(join(f.root, "design/pages"), { recursive: true });
  writeFileSync(
    join(f.root, "design/pages/Home.tsx"),
    'import "../tokens.css";\nexport default () => <h1 style={{ color: "var(--color-brand)" }}>Hello</h1>;\n'
  );

  let daemon: Daemon | undefined, b: Browser | undefined;
  try {
    daemon = await startDaemon(f);
    b = await launchBrowser(chrome!, f.profile);
    const { ev } = b;
    await b.viewport(1200, 900);
    await b.open(daemon.base, "document.querySelector('#tokens-open')");

    // Open Token Browser from project menu
    await ev("document.querySelector('#tokens-open').click()");
    await until(() => ev("document.querySelector('#tokens-dialog').open"));
    await until(() => ev("document.querySelectorAll('#tokens-dialog .tok-row').length === 40"));
    expect(await ev("document.querySelector('#tokens-more')?.textContent")).toContain("remaining");

    // Incremental load more
    await ev("document.querySelector('#tokens-more').click()");
    await until(() => ev("document.querySelectorAll('#tokens-dialog .tok-row').length > 40"));

    // Search for brand color, inspect theme override and usages
    await ev(`(() => {
      const i = document.querySelector('#tokens-search');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'brand');
      i.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await until(() => ev("document.querySelectorAll('#tokens-dialog .tok-row').length === 1"));
    expect(await ev("document.querySelector('#tokens-dialog .tok-row').textContent")).toContain("dark override");
    await ev("document.querySelector('[data-token=\"color/brand\"]').click()");
    await until(() => ev("document.querySelector('#tokens-dialog .tok-usages')?.textContent.includes('design/pages/Home.tsx')"));
    expect(await ev("document.querySelector('#tokens-dialog .tok-compare')?.textContent")).toContain("#60a5fa");

    // Preview + Cancel leaves files byte-identical
    const jsonBefore = readFileSync(tokens.tokensPath(f.root), "utf8");
    const cssBefore = readFileSync(tokens.cssPath(f.root), "utf8");
    await ev(`(() => {
      const i = document.querySelector('#tok-edit-light');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, '#1d4ed8');
      i.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await ev("document.querySelector('#tok-preview-btn').click()");
    await until(() => ev("document.querySelector('#tokens-preview')?.textContent.includes('design/tokens.json, design/tokens.css')"));
    expect(readFileSync(tokens.tokensPath(f.root), "utf8")).toBe(jsonBefore);
    expect(readFileSync(tokens.cssPath(f.root), "utf8")).toBe(cssBefore);
    await ev("document.querySelector('#tok-cancel').click()");
    expect(readFileSync(tokens.tokensPath(f.root), "utf8")).toBe(jsonBefore);
    expect(readFileSync(tokens.cssPath(f.root), "utf8")).toBe(cssBefore);

    // Preview + Confirm updates both source JSON and generated CSS with description preserved
    await ev(`(() => {
      const i = document.querySelector('#tok-edit-light');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, '#1d4ed8');
      i.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await ev("document.querySelector('#tok-preview-btn').click()");
    await until(() => ev("!!document.querySelector('#tok-confirm-btn')"));
    await ev("document.querySelector('#tok-confirm-btn').click()");
    await until(() => readFileSync(tokens.tokensPath(f.root), "utf8").includes("#1d4ed8"));
    expect(readFileSync(tokens.tokensPath(f.root), "utf8")).toContain("Primary interactive actions");
    expect(readFileSync(tokens.cssPath(f.root), "utf8")).toContain("--color-brand: #1d4ed8");
  } finally {
    b?.close();
    await daemon?.stop();
    f.cleanup();
  }
}, 120000);
