import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zod from "@oh-my-pi/omptype/zod";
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
  type Audit = (id: string, input: Record<string, unknown>, signal: AbortSignal, update: undefined,
    ctx: ExtensionContext) => Promise<{ details: { token: string; slot: number; slots: number; round: number;
      candidate?: string; text?: string; failures: string[]; revision: string } }>;
  let audit: Audit;
  let command: (args: string, ctx: ExtensionContext) => Promise<void>;
  let prepare: (event: { systemPrompt: string[] }, ctx: ExtensionContext) => { systemPrompt: string[] } | undefined;
  const sent: string[] = [];
  const findings: string[] = [];
  let scheduled: (() => Promise<void>) | undefined;
  let messageStart: (event: { message: { role: string } }, ctx: ExtensionContext) => void;
  let job: Promise<string> | undefined;
  advisorSwitcher({
    zod,
    registerTool(tool: { execute: Audit }) { audit = tool.execute; },
    registerCommand(name: string, cmd: { handler: typeof command }) { if (name === "audit") command = cmd.handler; },
    sendUserMessage(text: string) { sent.push(text); },
    sendMessage(message: { content: string }, options: { triggerTurn: boolean; deliverAs: string }) {
      if (options.triggerTurn && options.deliverAs === "nextTurn") findings.push(message.content);
    },
    on(name: string, handler: Stop & typeof prepare) {
      if (name === "session_stop") stop = handler;
      if (name === "before_agent_start") prepare = handler;
      if (name === "message_start") messageStart = handler as unknown as typeof messageStart;
    },
  } as unknown as ExtensionAPI);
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
  const state = { allow: true, ui: true, kind: "main", mode: "tui" };
  function context() {
    return {
      cwd, agent: { kind: state.kind }, hasUI: state.ui, sessionManager: { getSessionId: () => event.session_id },
      mode: state.mode,
      setTimeout(callback: () => Promise<void>, ms = 0) {
        if (ms !== 0 || scheduled) throw new Error("Expected one immediate background review");
        scheduled = () => withActiveSettings(settings, callback);
      },
      startAsyncJob(_label: string, run: (job: { signal: AbortSignal }) => Promise<string>) {
        job = run({ signal: controller.signal });
        return "review";
      },
      models: { current: () => ({ provider: "writer", id: last.model }), list: () => models },
      modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "local-test" }) },
      ui: {
        notify: (message: string) => notices.push(message),
        confirm: async (_title: string, message: string) => { prompts.push(message); return state.allow; },
      },
    } as unknown as ExtensionContext;
  }
  function settle() {
    return withActiveSettings(settings, () => stop(event, context()));
  }
  function background() {
    const callback = scheduled;
    scheduled = undefined;
    return callback?.();
  }
  async function run(writer = "one") {
    last.model = writer;
    messageStart({ message: { role: "user" } }, context());
    await settle();
    await background();
  }
  async function review(args: Record<string, unknown> = {}) {
    const input = { action: "start", stage: "design", target: "original design", evidence: "confirmed goals", ...args };
    return (await withActiveSettings(settings, () => audit("call", input, controller.signal, undefined, context()))).details;
  }
  return { run, state, event, notices, prompts, controller, review, sent,
    settle, background, findings, job: () => job,
    nextRequest: () => messageStart({ message: { role: "user" } }, context()),
    command: (args: string) => command(args, context()),
    policy: () => prepare({ systemPrompt: ["existing policy"] }, context())?.systemPrompt };
}

test("each slot starts at its own primary; critical feedback ends that slot, not the chain", async () => {
  const failing = createMockModel({ id: "primary", handler: { stopReason: "error", errorMessage: "quota" } });
  const a = createMockModel({ id: "a", handler: { content: ["Fix the race"] } });
  const b = createMockModel({ id: "b", handler: { content: ["Check the boundary"] } });
  const unused = createMockModel({ id: "unused", handler: { content: ["wrong backup"] } });
  const s = await session({ "writer/one": [
    ["mock/missing", "mock/primary", "mock/a", "mock/unused"], ["mock/primary", "mock/b"], "mock/a",
  ] }, [failing, a, b, unused]);
  await s.run();
  expect(s.findings).toEqual([
    expect.stringContaining("Fix the race"), expect.stringContaining("Check the boundary"), expect.stringContaining("Fix the race"),
  ]);
  expect(failing.calls).toHaveLength(2);
  expect(unused.calls).toHaveLength(0);
  const input = JSON.stringify(b.calls[0].context.messages);
  for (const text of ["current request", "changed code", "applied changes", "result"]) expect(input).toContain(text);
  for (const text of ["previous task", "private reasoning", "Fix the race"]) expect(input).not.toContain(text);
  s.event.stop_hook_active = true;
  await s.run();
  expect(a.calls).toHaveLength(2);
});

test("exhaustion warns and continues; empty and failed responses never satisfy a slot", async () => {
  const empty = createMockModel({ id: "empty", handler: { content: ["  "] } });
  const failed = createMockModel({ id: "bad", handler: { throw: "provider unavailable" } });
  const backup = createMockModel({ id: "backup", handler: { content: ["real finding"] } });
  const s = await session({ "writer/one": [["mock/empty", "mock/bad"], ["mock/empty", "mock/backup"]] }, [empty, failed, backup]);
  await s.run();
  expect(s.findings[0]).toContain("real finding");
  expect(s.notices.join(" ")).toMatch(/slot 1.*mock\/empty.*mock\/bad/i);
});

test("HTTP throttling identifies the failed slot without disclosing the provider body", async () => {
  const ok = createMockModel({ id: "ok", handler: { content: ["PASS"] } });
  const limited = createMockModel({ id: "limited", handler: {
    responseStatus: 429, responseHeaders: { "x-detail": "private request header" },
    stopReason: "error", errorId: 429, errorMessage: "Too many requests: private request payload",
  } });
  const s = await session({ "writer/one": ["mock/ok", "mock/ok", "mock/limited"] }, [ok, limited]);
  await s.run();
  expect(s.notices.join(" ")).toMatch(/slot 3 failed: mock\/limited.*HTTP 429.*rate limit/i);
  expect(s.notices.join(" ")).not.toContain("private request");
});

test("a timeout after throttling reports the retry status separately from the terminal error", async () => {
  const slow = createMockModel({ id: "slow", handler: (_input, options) => {
    options?.onProviderRetry?.({ at: Date.now(), attempt: 1, status: 429, delayMs: 15000, reason: "private retry body" });
    return { stopReason: "error", errorMessage: "Request timed out" };
  } });
  const s = await session({ "writer/one": "mock/slow" }, [slow]);
  await s.run();
  expect(s.notices.join()).toMatch(/timeout.*retry.*HTTP 429/i);
  expect(s.notices.join()).not.toContain("private retry body");
});

test("targeted review retains a safe failure category when a backup succeeds", async () => {
  const failed = createMockModel({ id: "failed", handler: {
    stopReason: "error", errorMessage: "maximum context length is 1000 tokens; sensitive target",
  } });
  const backup = createMockModel({ id: "backup", handler: { content: ["APPROVED"] } });
  const s = await session({ "writer/one": [["mock/failed", "mock/backup"]] }, [failed, backup]);
  const result = await s.review();
  expect(result.candidate).toBe("mock/backup");
  expect(result.failures.join()).toContain("context-overflow");
  expect(result.failures.join()).not.toContain("sensitive target");
});

test("project overrides only its writer with consent; clean reviews and unmapped writers do not continue", async () => {
  const model = createMockModel({ id: "ok", handler: { content: ["PASS"] } });
  const s = await session({ "writer/one": "mock/ok", "writer/two": "mock/ok" }, [model], { "writer/one": ["mock/ok", "mock/ok"] });
  await s.run("unknown");
  await s.run("two");
  expect(s.prompts).toHaveLength(0);
  expect(model.calls).toHaveLength(1);
  await s.run();
  expect(s.prompts[0]).toContain("mock/ok");
  expect(model.calls).toHaveLength(3);
  await s.run();
  expect(s.prompts).toHaveLength(1);
  expect(model.calls).toHaveLength(5);
  expect(s.findings).toEqual([]);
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
  await s.run();
  expect(s.findings[0]).toContain("found issue");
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
  await s.run();
  expect(s.findings).toEqual([]);
  expect(model.calls).toHaveLength(1);
  expect(next.calls).toHaveLength(0);
});

test("late slots and long candidate lists are executed without a fixed limit", async () => {
  const ok = createMockModel({ id: "ok", handler: { content: ["PASS"] } });
  const end = createMockModel({ id: "end", handler: { content: ["last finding"] } });
  const candidates = Array.from({ length: 256 }, (_, i) => `mock/missing-${i}`);
  const s = await session({ "writer/one": [...Array(40).fill("mock/ok"), [...candidates, "mock/end"]] }, [ok, end]);
  await s.run();
  expect(s.findings[0]).toContain("last finding");
  expect(ok.calls).toHaveLength(40);
});

test("the stop hook returns before review; findings wake the writer while later slots run", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const a = createMockModel({ id: "a", handler: { content: ["first finding"] } });
  const slow = createMockModel({ id: "slow", handler: async () => {
    started.resolve();
    await gate.promise;
    return { stopReason: "error", errorMessage: "quota" };
  } });
  const b = createMockModel({ id: "b", handler: { content: ["last finding"] } });
  const s = await session({ "writer/one": ["mock/a", ["mock/slow", "mock/b"]] }, [slow, a, b]);
  expect(await s.settle()).toBeUndefined();
  expect(a.calls).toHaveLength(0);
  const review = s.background();
  await started.promise;
  expect(s.findings).toEqual([expect.stringContaining("first finding")]);
  await s.settle();
  expect(s.background()).toBeUndefined();
  gate.resolve();
  await review;
  expect(s.findings).toEqual([expect.stringContaining("first finding"), expect.stringContaining("last finding")]);
  await s.settle();
  expect(s.background()).toBeUndefined();
  expect([slow.calls.length, a.calls.length, b.calls.length]).toEqual([1, 1, 1]);
});

test("a new request cancels a queued review before disclosure and can start its own review", async () => {
  const model = createMockModel({ id: "a", handler: { content: ["current issue"] } });
  const s = await session({}, [model], { "writer/one": "mock/a" });
  await s.settle();
  s.nextRequest();
  await s.background();
  expect(s.prompts).toEqual([]);
  expect(model.calls).toHaveLength(0);
  await s.settle();
  await s.background();
  expect(s.findings).toEqual([expect.stringContaining("current issue")]);
});

test("a new user request cancels background work before the next slot", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const slow = createMockModel({ id: "slow", handler: async (_input, options) => {
    const signal = options!.signal!;
    started.resolve(signal);
    const aborted = Promise.withResolvers<void>();
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    await aborted.promise;
    return { content: ["stale"] };
  } });
  const b = createMockModel({ id: "b", handler: { content: ["unexpected"] } });
  const s = await session({ "writer/one": ["mock/slow", "mock/b"] }, [slow, b]);
  await s.settle();
  const review = s.background();
  const signal = await started.promise;
  s.nextRequest();
  expect(signal.aborted).toBeTrue();
  await review;
  expect(s.findings).toEqual([]);
  expect(b.calls).toHaveLength(0);
});

test("print mode keeps background work alive through an OMP job and skips its wake", async () => {
  const gate = Promise.withResolvers<void>();
  const slow = createMockModel({ id: "slow", handler: async () => {
    await gate.promise;
    return { content: ["headless finding"] };
  } });
  const s = await session({ "writer/one": "mock/slow" }, [slow]);
  s.state.mode = "print";
  await s.settle();
  gate.resolve();
  expect(await s.job()).toContain("headless finding");
  await s.settle();
  expect(slow.calls).toHaveLength(1);
  expect(s.findings).toEqual([]);
});

test("manual commands preserve the target; authoring policy stays out of child sessions", async () => {
  const s = await session({}, []);
  await s.command("notes/decision with spaces.md\nCheck the estimates.");
  expect(s.sent[0]).toContain("notes/decision with spaces.md\nCheck the estimates.");
  expect(s.policy()?.[0]).toBe("existing policy");
  expect(s.policy()?.join(" ")).toContain("skill://adversarial-audit");
  s.state.kind = "sub";
  expect(s.policy()).toBeUndefined();
  await expect(s.review()).rejects.toThrow(/main/);
});

test("a fifth-round failure replaces only that candidate, blind, then a repeated model starts fresh", async () => {
  const a = createMockModel({ id: "a", responses: [
    ...Array(4).fill({ content: ["private blocker"] }), { stopReason: "error", errorMessage: "quota" },
  ] });
  const b = createMockModel({ id: "b", handler: { content: ["APPROVED: read all"] } });
  const s = await session({ "writer/one": [["mock/a", "mock/b"], "mock/b"] }, [a, b]);
  let result = await s.review();
  const first = result.revision;
  for (let n = 2; n <= 5; n++) {
    result = await s.review({ action: "followup", token: result.token, target: `draft ${n}`, feedback: "private rebuttal" });
  }
  expect(result).toMatchObject({ slot: 1, slots: 2, candidate: "mock/b", round: 1 });
  expect(result.revision).not.toBe(first);
  expect(result.failures.join()).toContain("mock/a");
  expect(JSON.stringify(a.calls[4].context.messages)).toContain("private blocker");
  const next = await s.review({ action: "next", token: result.token, target: "final draft" });
  expect(next).toMatchObject({ slot: 2, candidate: "mock/b", round: 1 });
  expect(b.calls.map(c => c.context.messages.length)).toEqual([1, 1]);
  expect(JSON.stringify(b.calls[0].context)).toContain("draft 5");
  expect(JSON.stringify(b.calls)).not.toMatch(/private|original design|current request|mock\/a/);
  await expect(s.review({ action: "next", token: next.token })).rejects.toThrow(/last slot/);
});

test("ordinary exhaustion never substitutes; stale or mismatched rounds cannot advance", async () => {
  const a = createMockModel({ id: "a", handler: { content: ["CHANGES REQUIRED: incorrect unit"] } });
  const b = createMockModel({ id: "b", handler: { content: ["PASS"] } });
  const s = await session({ "writer/one": [["mock/a", "mock/b"]] }, [a, b]);
  let result = await s.review();
  const follow = (token: string, stage = "design") => s.review({ action: "followup", token, stage, feedback: "recheck" });
  await expect(follow(result.token, "plan")).rejects.toThrow(/stage/);
  const old = result.token;
  for (let i = 2; i <= 5; i++) result = await follow(result.token);
  await expect(follow(old)).rejects.toThrow(/stale/);
  await expect(follow(result.token)).rejects.toThrow(/five/);
  expect(a.calls).toHaveLength(5);
  expect(b.calls).toHaveLength(0);
});

test("failed slots do not hide later slots or silently grant approval", async () => {
  const ok = createMockModel({ id: "ok", handler: { content: ["checked"] } });
  const s = await session({ "writer/one": [Array.from({ length: 60 }, (_, i) => `mock/missing${i}`),
    ...Array(12).fill("mock/ok")] }, [ok]);
  let result = await s.review({ stage: "manual" });
  expect(result.failures).toHaveLength(60);
  expect(result.candidate).toBeUndefined();
  for (let i = 2; i <= 13; i++) {
    result = await s.review({ action: "next", stage: "manual", token: result.token });
    expect(result.slot).toBe(i);
    expect(result.text).toBe("checked");
  }
  expect(ok.calls).toHaveLength(12);
});

test("project audit consent is separate from transcript consent; cancellation never tries a backup", async () => {
  const cancel = createMockModel({ id: "cancel", handler: () => { s.controller.abort(); return { content: ["late"] }; } });
  const b = createMockModel({ id: "b", handler: { content: ["PASS"] } });
  const s = await session({}, [cancel, b], { "writer/one": [["mock/cancel", "mock/b"]] });
  s.state.ui = false;
  await expect(s.review()).rejects.toThrow(/confirmation/);
  s.state.ui = true;
  s.state.allow = false;
  await expect(s.review()).rejects.toThrow(/denied/);
  expect(cancel.calls).toHaveLength(0);
  s.state.allow = true;
  s.event.session_id = "another";
  await expect(s.review()).rejects.toThrow();
  expect(b.calls).toHaveLength(0);
  expect(s.prompts.at(-1)).toContain("evidence");
});

test("plan evidence goes only to consenting reviewers; approval to review is not transcript consent", async () => {
  const model = createMockModel({ id: "a", handler: { content: ["UNRESOLVED: missing rollout"] } });
  const s = await session({}, [model], { "writer/one": "mock/a", "writer/two": "mock/a" });
  const result = await s.review({ stage: "plan", target: "rollout plan", evidence: "approved design" });
  const prompt = JSON.stringify(model.calls[0].context);
  expect(prompt).toContain("approved design");
  expect(prompt).not.toContain("current request");
  await s.run();
  expect(s.prompts).toHaveLength(2);
  expect(s.prompts[1]).toContain("current request");
  await s.run("two");
  await expect(s.review({ stage: "plan", action: "followup", token: result.token, feedback: "decision" }))
    .rejects.toThrow(/writer/);
  expect(model.calls).toHaveLength(3);
});

test("only the current audited request skips routine review, including after a synthetic message", async () => {
  const model = createMockModel({ id: "a", handler: { content: ["PASS"] } });
  const s = await session({ "writer/one": "mock/a" }, [model]);
  await s.review();
  s.event.messages.push({ role: "toolResult", toolName: "audit_review", content: [{ type: "text", text: "private finding" }] } as never,
    { role: "user", synthetic: true, content: "resume", timestamp: 0 });
  await s.run();
  expect(model.calls).toHaveLength(1);
  s.event.messages.push({ role: "user", content: "unrelated request", timestamp: 1 });
  await s.run();
  expect(model.calls).toHaveLength(2);
  expect(JSON.stringify(model.calls[1].context)).not.toContain("private finding");
});
