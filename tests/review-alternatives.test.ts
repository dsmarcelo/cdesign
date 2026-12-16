import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import type { ReviewSession } from "../src/review-contract";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { livePreviewURL, ReviewVariant, type ReviewFocus } from "../ui/Review";
import { complete, finding, fixture, page, paragraph, proposal, source, until } from "./review-fixture";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });
const colors = ["#111111", "#222222", "#333333", "#444444", "#555555", "#666666", "#777777", "#888888", "#999999", "#aaaaaa"];

async function setup() {
  const t = fixture("cdesign-review-versions-");
  cleanup.push(t.remove);
  t.reply = [finding()];
  const { id } = t.review.start("http://unused", { flowId: "main" });
  const s = await until(() => t.review.view(id), complete);
  const f = s.findings[0];
  const ask = (body: Record<string, unknown> = {}) => t.review.alternatives(id, { findingId: f.id, revision: f.revision, ...body });
  const settled = () => until(() => t.review.view(id), (v) => !v.findings[0].exploring);
  return { t, id, f, ask, settled };
}
const reply = (values: (id: string) => unknown[]) => (prompt: string) => values(JSON.parse(/\nFinding: (.*)\n/.exec(prompt)![1]).id);
const extra = (s: ReviewSession) => s.findings[0].versions!.filter((v) => v.id !== "original");

test("count is bounded, direction is optional and the original proposal and decision stay", async () => {
  const { t, id, f, ask, settled } = await setup();
  for (const count of [0, 11, 1.5, "3", null]) expect(() => ask({ count })).toThrow("1 to 10");
  expect(() => ask({ direction: "x".repeat(2001) })).toThrow("2,000");
  t.review.decide(id, { findingId: f.id, revision: 1, decision: "accepted" });
  t.answer = reply((fid) => colors.map((c) => proposal(fid, c)));
  ask({ count: 10, direction: "   " });
  expect(() => ask()).toThrow("already being generated");
  const s = await settled();
  expect(extra(s)).toHaveLength(10);
  expect(extra(s).every((v) => v.status === "ready" && v.direction === null)).toBe(true);
  expect(t.prompts.at(-1)).toContain("No direction given");
  expect(s.findings[0]).toMatchObject({ correction: "Use a stronger red", decision: "accepted", revision: 1, activeVersion: "original" });
  expect(fs.readFileSync(join(t.root, page), "utf8")).toBe(source);
});

test("default count is three; a custom direction is sent; a bad item fails alone and can be retried", async () => {
  const { t, f, ask, settled, id } = await setup();
  t.answer = reply((fid) => [proposal(fid, "#222222"), { ...proposal(fid, "#333333"), elementId: paragraph }, proposal(fid, "#222222")]);
  ask({ direction: "  warmer  " });
  let s = await settled();
  expect(t.prompts.at(-1)).toContain('Direction: "warmer"');
  expect(extra(s).map((v) => v.status)).toEqual(["ready", "failed", "failed"]);
  t.answer = reply((fid) => [proposal(fid, "#444444")]);
  t.review.alternatives(id, { findingId: f.id, revision: 1, retry: extra(s)[1].id });
  s = await settled();
  expect(extra(s).map((v) => [v.status, v.correction])).toEqual([["ready", "Use #222222"], ["ready", "Use #444444"], ["failed", expect.any(String)]]);
});

test("selecting a version changes the proposal that is decided and applied; the original can come back", async () => {
  const { t, id, f, ask, settled } = await setup();
  t.answer = reply((fid) => [proposal(fid, "#222222")]);
  ask({ count: 1 });
  let s = await settled();
  const other = extra(s)[0];
  s = t.review.select(id, { findingId: f.id, revision: 1, versionId: other.id });
  expect(s.findings[0]).toMatchObject({ correction: "Use #222222", revision: 2, activeVersion: other.id });
  expect(s.findings[0].decision).toBeUndefined();
  expect(() => t.review.select(id, { findingId: f.id, revision: 1, versionId: "original" })).toThrow("revised");
  s = t.review.select(id, { findingId: f.id, revision: 2, versionId: "original" });
  expect(s.findings[0].correction).toBe("Use a stronger red");
  t.review.select(id, { findingId: f.id, revision: 3, versionId: other.id });
  t.review.decide(id, { findingId: f.id, revision: 4, decision: "accepted" });
  await t.review.apply("http://unused", id, {});
  expect(fs.readFileSync(join(t.root, page), "utf8")).toContain("#222222");
});

test("a preview is the live copy where its origin resolves, and the screenshot otherwise", () => {
  const before = globalThis.location;
  const at = (href: string) => Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(href) });
  const render = (extra: Partial<ReviewFocus>) => renderToStaticMarkup(createElement(ReviewVariant, {
    focus: { frameId: "root", original: false, turn: 0, variantImage: "shot.webp", ...extra }, className: "v", title: "t" }));
  try {
    at("http://demo.localhost:4747/");
    expect(render({ variantLive: "abc" })).toContain('src="http://rp-abc.demo.localhost:4747/"');
    expect(render({})).toContain('src="/__cd/chat/image/shot.webp"');
    at("https://tunnel.example.com/");
    expect(livePreviewURL("abc")).toBeNull();
    expect(render({ variantLive: "abc" })).toContain("<img");
  } finally { Object.defineProperty(globalThis, "location", { configurable: true, value: before }); }
});

test("late answers after a source change or a restart do not land", async () => {
  const { t, id, ask, settled } = await setup();
  t.answer = reply((fid) => [proposal(fid, "#222222")]);
  let release = t.hold();
  ask({ count: 1 });
  fs.writeFileSync(join(t.root, page), source + "<!-- changed -->");
  release();
  let s = await settled();
  expect(extra(s)[0]).toMatchObject({ status: "failed", error: expect.stringContaining("source changed") });
  fs.writeFileSync(join(t.root, page), source);

  release = t.hold();
  ask({ count: 1 });
  const restarted = t.open();
  expect(restarted.view(id).findings[0].exploring).toBeUndefined();
  expect(restarted.view(id).findings[0].versions!.at(-1)).toMatchObject({ status: "failed", error: expect.stringContaining("closed") });
  release();
  await settled();
});
