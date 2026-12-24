import { expect, test } from "bun:test";
import { parseSteps } from "../src/act";

test("steps are read by how many values each one takes", () => {
  expect(parseSteps(["click", "Buy now", "fill", "E-mail", "", "press", "Enter"])).toEqual([
    { action: "click", target: "Buy now" }, { action: "fill", target: "E-mail", value: "" }, { action: "press", target: "Enter" }]);
  expect(() => parseSteps(["tap", "Buy"])).toThrow('Unknown step "tap"');
  expect(() => parseSteps(["toString", "Buy"])).toThrow("Unknown step");
  expect(() => parseSteps(["fill", "E-mail"])).toThrow("needs a field and a text");
  expect(() => parseSteps([])).toThrow("at least one step");
});
