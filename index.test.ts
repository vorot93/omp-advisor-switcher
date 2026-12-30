import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai";
import { createMockModel, registerMockApi, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ExtensionAPI, ExtensionContext, SessionStopEvent, SessionStopEventResult } from "@oh-my-pi/pi-coding-agent";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import advisorSwitcher from "./index";

const source = "advisor-switcher-tests";
beforeAll(() => registerMockApi(source));
afterAll(() => unregisterCustomApis(source));

async function session(chains: Record<string, unknown>, models: MockModel[], project?: Record<string, unknown>) {
  const root = await mkdtemp(join(tmpdir(), "advisor-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  let settings: Settings;
  try {
    await Bun.write(join(agentDir, "config.yml"), JSON.stringify({ advisorSwitcher: { chains } }));
    if (project) await Bun.write(join(cwd, ".omp/config.yml"), JSON.stringify({ advisorSwitcher: { chains: project } }));
    settings = await Settings.loadReadOnly({ cwd, agentDir });
  } finally {
    await rm(root, { recursive: true });
  }
  type Stop = (event: SessionStopEvent, ctx: ExtensionContext) => Promise<SessionStopEventResult | void>;
  let stop: Stop;
  advisorSwitcher({ on(name: string, handler: Stop) { if (name === "session_stop") stop = handler; } } as unknown as ExtensionAPI);
  const notices: string[] = [];
  const prompts: string[] = [];
  const controller = new AbortController();
  const last = { role: "assistant", provider: "writer", model: "one", stopReason: "stop", content: [{ type: "text", text: "result" }] };
  const event = {
    type: "session_stop", session_id: "test", stop_hook_active: false, signal: controller.signal,
    last_assistant_message: last,
    messages: [
      { role: "user", content: "previous task" }, { role: "user", content: "current request" },
      { role: "assistant", content: [{ type: "thinking", thinking: "private reasoning" }, { type: "toolCall", name: "edit", arguments: { new: "changed code" } }] },
      { role: "toolResult", toolName: "edit", content: [{ type: "text", text: "applied changes" }] }, last,
    ],
  } as unknown as SessionStopEvent;
  const state = { allow: true, ui: true, kind: "main" };
  function run(writer = "one") {
    last.model = writer;
    const ctx = {
      cwd, agent: { kind: state.kind }, hasUI: state.ui,
      models: { current: () => ({ provider: "writer", id: writer }), list: () => models },
      modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "local-test" }) },
      ui: {
        notify: (message: string) => notices.push(message),
        confirm: async (_title: string, message: string) => { prompts.push(message); return state.allow; },
      },
    } as unknown as ExtensionContext;
    return withActiveSettings(settings, () => stop(event, ctx));
  }
  return { run, state, event, notices, prompts, controller };
}

test("each slot starts at its own primary; critical feedback ends that slot, not the chain", async () => {
  const failing = createMockModel({ id: "primary", handler: { stopReason: "error", errorMessage: "quota" } });
  const a = createMockModel({ id: "a", handler: { content: ["Fix the race"] } });
  const b = createMockModel({ id: "b", handler: { content: ["Check the boundary"] } });
  const unused = createMockModel({ id: "unused", handler: { content: ["wrong backup"] } });
  const s = await session({ "writer/one": [
    ["mock/missing", "mock/primary", "mock/a", "mock/unused"], ["mock/primary", "mock/b"], "mock/a",
  ] }, [failing, a, b, unused]);
  const result = await s.run();
  expect(result?.continue).toBeTrue();
  expect(result?.additionalContext).toMatch(/Fix the race[\s\S]*Check the boundary[\s\S]*Fix the race/);
  expect(failing.calls).toHaveLength(2);
  expect(unused.calls).toHaveLength(0);
  const input = JSON.stringify(b.calls[0].context.messages);
  for (const text of ["current request", "changed code", "applied changes", "result"]) expect(input).toContain(text);
  for (const text of ["previous task", "private reasoning", "Fix the race"]) expect(input).not.toContain(text);
  s.event.stop_hook_active = true;
  expect(await s.run()).toBeUndefined();
  expect(a.calls).toHaveLength(2);
});

test("exhaustion warns and continues; empty and failed responses never satisfy a slot", async () => {
  const empty = createMockModel({ id: "empty", handler: { content: ["  "] } });
  const failed = createMockModel({ id: "bad", handler: { throw: "provider unavailable" } });
  const backup = createMockModel({ id: "backup", handler: { content: ["real finding"] } });
  const s = await session({ "writer/one": [["mock/empty", "mock/bad"], ["mock/empty", "mock/backup"]] }, [empty, failed, backup]);
  expect((await s.run())?.additionalContext).toContain("real finding");
  expect(s.notices.join(" ")).toMatch(/slot 1.*mock\/empty.*mock\/bad/i);
});

test("project overrides only its writer with consent; clean reviews and unmapped writers do not continue", async () => {
  const model = createMockModel({ id: "ok", handler: { content: ["PASS"] } });
  const s = await session({ "writer/one": "mock/ok", "writer/two": "mock/ok" }, [model], { "writer/one": ["mock/ok", "mock/ok"] });
  expect(await s.run("unknown")).toBeUndefined();
  expect(await s.run("two")).toBeUndefined();
  expect(s.prompts).toHaveLength(0);
  expect(model.calls).toHaveLength(1);
  expect(await s.run()).toBeUndefined();
  expect(s.prompts[0]).toContain("mock/ok");
  expect(model.calls).toHaveLength(3);
  await s.run();
  expect(s.prompts).toHaveLength(1);
  expect(model.calls).toHaveLength(5);
});

test("project chains cannot dispatch in headless mode or after denied consent", async () => {
  const model = createMockModel({ id: "private", handler: { content: ["PASS"] } });
  const s = await session({}, [model], { "writer/one": "mock/private" });
  s.state.ui = false;
  await s.run();
  s.state.ui = true;
  s.state.allow = false;
  await s.run();
  expect(s.prompts).toHaveLength(1);
  expect(model.calls).toHaveLength(0);
});

test("invalid settings identify the broken slot before any reviews run", async () => {
  const model = createMockModel({ id: "ok", handler: { content: ["PASS"] } });
  const s = await session({ "writer/one": ["mock/ok", []] }, [model]);
  await s.run();
  expect(s.notices.join(" ")).toContain("writer/one[1]");
  expect(model.calls).toHaveLength(0);
});

test("unsupported effort and refusal fall through to a candidate with the requested effort", async () => {
  const plain = createMockModel({ id: "plain", handler: { content: ["not supported"] } });
  const refused = createMockModel({ id: "refused", handler: { content: ["refused"], stopDetails: { type: "refusal" } } });
  const reasoner = createMockModel({ id: "reasoner", reasoning: true, handler: { content: ["found issue"] } });
  Object.assign(reasoner, { thinking: { efforts: [Effort.High] } });
  const s = await session({ "writer/one": [["mock/plain#high", "mock/refused", "mock/reasoner#high"]] }, [plain, refused, reasoner]);
  expect((await s.run())?.additionalContext).toContain("found issue");
  expect(reasoner.calls[0].options?.reasoning).toBe(Effort.High);
  expect(plain.calls).toHaveLength(0);
});

test("subagents and cancellation cannot trigger additional reviews", async () => {
  const model = createMockModel({ id: "cancel", handler: () => { s.controller.abort(); return { content: ["late"] }; } });
  const next = createMockModel({ id: "next", handler: { content: ["unexpected"] } });
  const s = await session({ "writer/one": [["mock/cancel", "mock/next"], "mock/next"] }, [model, next]);
  s.state.kind = "sub";
  await s.run();
  expect(model.calls).toHaveLength(0);
  s.state.kind = "main";
  expect(await s.run()).toBeUndefined();
  expect(model.calls).toHaveLength(1);
  expect(next.calls).toHaveLength(0);
});

test("late slots and long candidate lists are executed without a fixed limit", async () => {
  const ok = createMockModel({ id: "ok", handler: { content: ["PASS"] } });
  const end = createMockModel({ id: "end", handler: { content: ["last finding"] } });
  const candidates = Array.from({ length: 256 }, (_, i) => `mock/missing-${i}`);
  const s = await session({ "writer/one": [...Array(40).fill("mock/ok"), [...candidates, "mock/end"]] }, [ok, end]);
  expect((await s.run())?.additionalContext).toContain("last finding");
  expect(ok.calls).toHaveLength(40);
});
