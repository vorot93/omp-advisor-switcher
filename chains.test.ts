import { expect, test } from "bun:test";
import { parseChains, parseScope } from "./chains";

test("only literal true enables transcripts; invalid flags leave explicit chains usable", () => {
  const chains = { "a/w": "p/solo" };
  expect(parseScope(undefined).reviewTranscripts).toBeFalse();
  expect(parseScope({ chains }).reviewTranscripts).toBeFalse();
  for (const reviewTranscripts of [true, false, "true", 1, null, {}]) {
    const input = { chains, reviewTranscripts };
    expect(parseScope(input).reviewTranscripts).toBe(typeof reviewTranscripts === "boolean" ? reviewTranscripts : "invalid");
    expect(parseChains(input).get("a/w")).toEqual([["p/solo"]]);
  }
  expect(() => parseScope({ chains, reviewTranscripts: true, extra: true })).toThrow("adversarialAudit.extra");
});

test("flat lists require every review; only nested lists specify backups", () => {
  const chains = parseChains({ chains: {
    "a/w": "p/solo",
    "b/w": ["p/one", "p/two"],
    "c/w": [["p/family/one#high", "p/two"], "p/one", ["p/one", "p/two"]],
  } });
  expect(chains.get("a/w")).toEqual([["p/solo"]]);
  expect(chains.get("b/w")).toEqual([["p/one"], ["p/two"]]);
  expect(chains.get("c/w")).toEqual([["p/family/one#high", "p/two"], ["p/one"], ["p/one", "p/two"]]);
  expect(chains.has("other/w")).toBeFalse();
});

test("long chains preserve late slots and distinct efforts within a slot", () => {
  const last = ["p/a#high", "p/a#low"];
  const chain = parseChains({ chains: { "a/w": [...Array(1024).fill("p/a"), last] } });
  expect(chain.get("a/w")?.[1024]).toEqual(last);
});

for (const [options, path] of [
  [{ chain: {} }, "adversarialAudit.chain"],
  [{ chains: [] }, "chains"],
  [{ chains: { "writer": "p/a" } }, "writer"],
  [{ chains: { "a/w#low": "p/a" } }, "a/w#low"],
  [{ chains: { "a/w": [] } }, "a/w"],
  [{ chains: { "a/w": ["p/a", []] } }, "a/w[1]"],
  [{ chains: { "a/w": [["p/a", "p/a"]] } }, "a/w[0][1]"],
  [{ chains: { "a/w": [["p/a", "p/b#invalid"]] } }, "a/w[0][1]"],
  [{ chains: { "a/w": [["p/a", null]] } }, "a/w[0][1]"],
] as const) {
  test(`invalid configuration identifies ${JSON.stringify(options)}`, () => {
    expect(() => parseChains(options)).toThrow(path);
  });
}
