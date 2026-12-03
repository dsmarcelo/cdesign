import { expect, test } from "bun:test";
import { describeUpdate } from "../ui/lib";
import type { UpdateState } from "../src/desktop-bridge";

const s = (p: Partial<UpdateState>): UpdateState => ({ phase: "idle", currentVersion: "0.1.0", canAutoInstall: true, packageFormat: "appimage", ...p });

test("nothing is shown in a browser or an unpackaged app", () => {
  expect(describeUpdate(null).action).toBeNull();
  expect(describeUpdate(s({ canAutoInstall: false, phase: "downloaded" })).action).toBeNull();
});

test("a downloaded update offers Restart & Update; a refused or failed one offers Retry with the reason", () => {
  expect(describeUpdate(s({ phase: "downloaded", availableVersion: "0.2.0" })).action).toEqual({ kind: "install", label: "Restart & Update to 0.2.0", disabled: false });
  const busy = describeUpdate(s({ phase: "downloaded", installFailed: true, busy: true, message: "An agent chat turn is still running." }));
  expect(busy).toMatchObject({ alert: true, text: "An agent chat turn is still running.", action: { kind: "retry", disabled: false } });
});

test("installing disables the action; downloading shows progress only", () => {
  expect(describeUpdate(s({ phase: "downloaded", installing: true })).action?.disabled).toBe(true);
  expect(describeUpdate(s({ phase: "downloading", message: "Downloading update (40%)…" }))).toEqual({ text: "Downloading update (40%)…", action: null, alert: false });
});

test("errors offer another check; up to date offers a manual check", () => {
  expect(describeUpdate(s({ phase: "error", message: "offline" }))).toMatchObject({ alert: true, action: { kind: "check" } });
  expect(describeUpdate(s({ phase: "not-available", message: "cdesign is up to date." }))).toMatchObject({ text: "cdesign is up to date.", action: { kind: "check" } });
});
