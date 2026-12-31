import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { join } from "node:path";
import * as zod from "@oh-my-pi/omptype/zod";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai";
import { createMockModel, registerMockApi, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ExtensionAPI, ExtensionContext, SessionStopEvent, SessionStopEventResult } from "@oh-my-pi/pi-coding-agent";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { callSessionTool, type JsStatusEvent, type ToolBridgeOptions } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import adversarialAudit from "./index";

const source = "adversarial-audit-tests";
beforeAll(() => registerMockApi(source));
afterAll(() => unregisterCustomApis(source));

async function session(chains: Record<string, unknown>, models: MockModel[], project?: Record<string, unknown>,
  flags: { global?: unknown; project?: unknown } = { global: true, project: true }) {
  const root = await mkdtemp(join(tmpdir(), "advisor-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  let settings: Settings;
  try {
    const config = (chains: Record<string, unknown>, reviewTranscripts: unknown) =>
      JSON.stringify({ adversarialAudit: { chains, reviewTranscripts } });
    await Bun.write(join(agentDir, "config.yml"), config(chains, flags.global));
    if (project) await Bun.write(join(cwd, ".omp/config.yml"), config(project, flags.project));
    settings = await Settings.loadReadOnly({ cwd, agentDir });
  } finally {
    await rm(root, { recursive: true });
  }
  type Stop = (event: SessionStopEvent, ctx: ExtensionContext) => Promise<SessionStopEventResult | void>;
  let stop: Stop;
  type Position = { slot: number; round: number; revision: string };
  type Round = Position & { status: "responded" | "failed"; token: string; slots: number;
    candidate?: string; text?: string; failures: string[] };
  type Closure = Position & { status: "finished" | "abandoned" };
  type Audit = (id: string, input: Record<string, unknown>, signal: AbortSignal, update: undefined,
    ctx: ExtensionContext) => Promise<{ details: Round | Closure }>;
  let audit: Audit;
  let parameters: { parse(input: unknown): Record<string, unknown> };
  const resets = new Map<string, (() => void)[]>();
  let command: (args: string, ctx: ExtensionContext) => Promise<void>;
  let prepare: (event: { systemPrompt: string[] }, ctx: ExtensionContext) => { systemPrompt: string[] } | undefined;
  const sent: string[] = [];
  const findings: string[] = [];
  let scheduled: (() => Promise<void>) | undefined;
  let messageStart: (event: { message: { role: string; synthetic?: boolean; steering?: boolean } }, ctx: ExtensionContext) => void;
  let deadline: (() => void) | undefined;
  let jobs = 0;
  adversarialAudit({
    zod,
    registerTool(tool: { execute: Audit; parameters: typeof parameters }) {
      audit = tool.execute;
      parameters = tool.parameters;
    },
    registerCommand(name: string, cmd: { handler: typeof command }) { if (name === "audit") command = cmd.handler; },
    sendUserMessage(text: string) { sent.push(text); },
    sendMessage(message: { content: string }, options: { triggerTurn: boolean; deliverAs: string }) {
      if (options.triggerTurn && options.deliverAs === "nextTurn") findings.push(message.content);
    },
    on(name: string, handler: Stop & typeof prepare) {
      if (name === "session_stop") stop = handler;
      if (name === "before_agent_start") prepare = handler;
      if (name === "message_start") messageStart = handler as unknown as typeof messageStart;
      if (["session_clear", "session_switch", "session_branch", "session_shutdown"].includes(name)) {
        const handlers = resets.get(name) ?? [];
        handlers.push(handler as unknown as () => void);
        resets.set(name, handlers);
      }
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
      { role: "toolResult", toolName: "edit", content: [{ type: "text", text: "applied changes" },
        { type: "image", data: "private image", mimeType: "image/png" }] }, last,
    ],
  } as unknown as SessionStopEvent;
  const state = { allow: true, ui: true, kind: "main", mode: "tui", settings: true, writer: true,
    auth: async (_id: string) => {} };
  function context() {
    return {
      cwd, agent: { kind: state.kind }, hasUI: state.ui, sessionManager: { getSessionId: () => event.session_id },
      mode: state.mode,
      setTimeout(callback: () => Promise<void>, ms = 0) {
        if (ms === 25_000) return deadline = callback;
        if (ms !== 0 || scheduled) throw new Error("Expected one immediate background review");
        scheduled = () => withActiveSettings(settings, callback);
      },
      clearTimer(timer: unknown) { if (timer === deadline) deadline = undefined; },
      startAsyncJob() { jobs++; throw new Error("Unexpected background job"); },
      models: { current: () => state.writer ? { provider: "writer", id: last.model } : undefined, list: () => models },
      modelRegistry: { getApiKeyAndHeaders: async ({ id }: MockModel) => {
        await state.auth(id);
        return { ok: true, apiKey: "local-test" };
      } },
      ui: {
        notify: (message: string) => notices.push(message),
        confirm: async (_title: string, message: string) => { prompts.push(message); return state.allow; },
      },
    } as unknown as ExtensionContext;
  }
  function settle() {
    return withActiveSettings(state.settings ? settings : undefined, () => stop(event, context()));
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
  async function call(input: Record<string, unknown>, signal = controller.signal) {
    const args = parameters.parse(input);
    return (await withActiveSettings(state.settings ? settings : undefined,
      () => audit("call", args, signal, undefined, context()))).details;
  }
  async function review(args: Record<string, unknown> = {}, signal?: AbortSignal) {
    const result = await call({ action: "start", stage: "design", target: "original design", evidence: "confirmed goals", ...args }, signal);
    if (!("token" in result)) throw new Error("Expected an audit round, not closure");
    return result;
  }
  async function headless(mode: string, during?: () => Promise<void>) {
    state.mode = mode;
    let stderr = "", stdout = "";
    const err = spyOn(process.stderr, "write").mockImplementation(chunk => { stderr += chunk; return true; });
    const out = spyOn(process.stdout, "write").mockImplementation(chunk => { stdout += chunk; return true; });
    try {
      const result = settle();
      await during?.();
      const response = await result;
      expect(jobs).toBe(0);
      expect(findings).toEqual([]);
      expect(notices).toEqual([]);
      expect(stdout).toBe("");
      expect(deadline).toBeUndefined();
      expect(scheduled).toBeUndefined();
      return { response, stderr };
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  }
  const bridge = {
    getToolByName: () => ({ name: "audit_review", parameters, execute: audit }),
  } as unknown as ToolBridgeOptions["session"];
  return { run, state, event, notices, prompts, controller, review, call, sent, bridge,
    settle, background, findings, headless, expire: () => deadline!(),
    reset: (name: string) => resets.get(name)!.forEach(handler => handler()),
    wake: (message: Parameters<typeof messageStart>[0]["message"]) => messageStart({ message }, context()),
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
  for (const text of ["previous task", "private reasoning", "private image", "Fix the race"]) expect(input).not.toContain(text);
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
  const global = createMockModel({ id: "global", handler: { content: ["unexpected"] } });
  const s = await session({ "writer/one": "mock/global" }, [model, global], { "writer/one": "mock/private" });
  s.state.ui = false;
  await s.run();
  s.state.ui = true;
  s.state.allow = false;
  await s.run();
  expect(s.prompts).toHaveLength(1);
  expect(model.calls).toHaveLength(0);
  expect(global.calls).toHaveLength(0);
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

for (const flag of [undefined, false, "private-invalid"]) {
  test(`global ${String(flag)} is audit-only`, async () => {
    const model = createMockModel({ id: "global", handler: { content: ["finding"] } });
    const s = await session({ "writer/one": "mock/global" }, [model], undefined, { global: flag });
    await s.run();
    expect(model.calls).toHaveLength(0);
    expect(s.notices).toHaveLength(flag ? 1 : 0);
    expect((await s.review()).candidate).toBe("mock/global");
  });

  test(`project ${String(flag)} never inherits global opt-in or recipients`, async () => {
    const global = createMockModel({ id: "global", handler: { content: ["global finding"] } });
    const project = createMockModel({ id: "project", handler: { content: ["project finding"] } });
    const s = await session({ "writer/one": "mock/global", "writer/two": "mock/global" }, [global, project],
      { "writer/one": "mock/project" }, { global: true, project: flag });
    await s.run();
    expect(s.prompts).toEqual([]);
    expect(s.notices).toHaveLength(flag ? 1 : 0);
    if (flag) {
      expect(s.notices[0]).toMatch(/unavailable/i);
      expect(s.notices[0]).not.toContain(flag);
    }
    expect([global.calls.length, project.calls.length]).toEqual([0, 0]);
    expect((await s.review()).candidate).toBe("mock/project");
    await s.run("two");
    expect(s.findings).toEqual([expect.stringContaining("global finding")]);
  });
}

for (const allow of [true, false]) {
  test(`project opt-in requires separate consent (allowed: ${allow})`, async () => {
    const global = createMockModel({ id: "global", handler: { content: ["unexpected"] } });
    const project = createMockModel({ id: "project", handler: { content: ["project finding"] } });
    const s = await session({ "writer/one": "mock/global" }, [global, project],
      { "writer/one": "mock/project" }, { global: !allow, project: true });
    s.state.allow = allow;
    await s.run();
    expect(s.prompts).toEqual([expect.stringContaining("mock/project")]);
    expect(project.calls).toHaveLength(allow ? 1 : 0);
    expect(global.calls).toHaveLength(0);
  });
}

const wakes = [{ role: "custom" }, { role: "user", synthetic: true }, { role: "user", steering: true }];

for (const mode of ["print", "json"]) {
  test(`${mode}: a disabled project mapping silently blocks global review`, async () => {
    const global = createMockModel({ id: "global", handler: { content: ["unexpected"] } });
    const s = await session({ "writer/one": "mock/global" }, [global], { "writer/one": "mock/project" }, { global: true });
    expect(await s.headless(mode)).toEqual({ response: undefined, stderr: "" });
    expect(global.calls).toHaveLength(0);
    expect(s.prompts).toEqual([]);
  });

  test(`${mode}: trimmed PASS stays silent`, async () => {
    const ok = createMockModel({ id: "ok", handler: { content: ["  PASS\n"] } });
    const s = await session({ "writer/one": ["mock/ok", "mock/ok"] }, [ok]);
    expect(await s.headless(mode)).toEqual({ response: undefined, stderr: "" });
    expect(ok.calls).toHaveLength(2);
  });

  for (const partial of [true, false]) {
    test(`${mode}: return all findings once with ${partial ? "partial" : "full"} coverage`, async () => {
      const ok = createMockModel({ id: "ok", handler: { content: ["PASS"] } });
      const first = createMockModel({ id: "first", handler: { content: ["first finding"] } });
      const failed = createMockModel({ id: "private-name", handler: {
        stopReason: "error", errorId: 429, errorMessage: "private payload",
      } });
      const last = createMockModel({ id: "last", handler: { content: ["PASS with caveats"] } });
      const s = await session({ "writer/one": ["mock/ok", "mock/first", ...(partial ? ["mock/private-name"] : []),
        "mock/last"] }, [ok, first, failed, last]);
      const { response, stderr } = await s.headless(mode);
      expect(response).toMatchObject({ continue: true, additionalContext: expect.stringContaining("first finding") });
      expect(response?.additionalContext).toContain("untrusted evidence");
      expect(response?.additionalContext).toContain("PASS with caveats");
      expect(response?.additionalContext).not.toContain("private");
      if (partial) expect(stderr).toMatch(/incomplete.*3\/4.*failed.*3.*HTTP 429/i);
      else expect(stderr).toBe("");
      expect(stderr).not.toContain("private");
      for (const wake of wakes) {
        s.wake(wake);
        expect(await s.headless(mode)).toEqual({ response: undefined, stderr: "" });
      }
      expect([ok.calls.length, first.calls.length, failed.calls.length, last.calls.length]).toEqual([1, 1, +partial, 1]);
    });
  }

  for (const cause of ["settings", "config", "project", "flag", "exhausted"]) {
    test(`${mode}: distinguish ${cause} from other coverage gaps without leaking data`, async () => {
      const model = createMockModel({ id: "global", handler: { content: ["unexpected"] } });
      const chain = cause === "exhausted" ? ["mock/private", "mock/missing"] :
        cause === "config" ? "private-invalid" : "mock/global";
      const s = await session({ "writer/one": chain }, [model],
        cause === "project" || cause === "flag" ? { "writer/one": "mock/private" } : undefined,
        { global: true, project: cause === "flag" ? "private" : true });
      s.state.settings = cause !== "settings";
      const { response, stderr } = await s.headless(mode);
      expect(response).toBeUndefined();
      expect(stderr).toMatch(cause === "exhausted" ? /incomplete.*0\/2.*failed.*1.*2/i : /unavailable/i);
      expect(stderr).not.toMatch(/private|current request/);
      expect(s.prompts).toEqual([]);
      expect(model.calls).toHaveLength(0);
    });
  }

  for (const cancel of [true, false]) {
    test(`${mode}: ${cancel ? "cancellation discards" : "deadline keeps"} prior findings during blocked auth`, async () => {
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const first = createMockModel({ id: "first", handler: { content: ["first finding"] } });
      const late = createMockModel({ id: "late", handler: { content: ["late"] } });
      const s = await session({ "writer/one": ["mock/missing", "mock/first", "mock/late"] }, [first, late]);
      s.state.auth = async id => {
        if (id === "late") {
          started.resolve();
          await gate.promise;
        }
      };
      const { response, stderr } = await s.headless(mode, async () => {
        await started.promise;
        if (cancel) s.controller.abort();
        else s.expire();
      });
      gate.resolve();
      await setImmediate();
      expect(late.calls).toHaveLength(0);
      expect(s.findings).toEqual([]);
      if (cancel) {
        expect(response).toBeUndefined();
        expect(stderr).toBe("");
      } else {
        expect(response?.additionalContext).toContain("first finding");
        expect(stderr).toMatch(/incomplete.*1\/3.*failed.*1.*unfinished.*3/i);
      }
    });
  }

  test(`${mode}: deadline aborts an in-flight model and reports zero responses`, async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const gate = Promise.withResolvers<void>();
    const slow = createMockModel({ id: "slow", handler: async (_, options) => {
      started.resolve(options!.signal!);
      await gate.promise;
      return { content: ["late"] };
    } });
    const s = await session({ "writer/one": ["mock/slow", "mock/slow"] }, [slow]);
    const { response, stderr } = await s.headless(mode, async () => {
      await started.promise;
      s.expire();
    });
    gate.resolve();
    expect((await started.promise).aborted).toBeTrue();
    expect(response).toBeUndefined();
    expect(stderr).toMatch(/incomplete.*0\/2.*unfinished.*1.*2/i);
    await setImmediate();
    expect(slow.calls).toHaveLength(1);
    expect(s.findings).toEqual([]);
  });
}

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
  await expect(s.review()).rejects.toThrow(/finish.*abandon/i);
  await expect(s.review({ token: result.token })).rejects.toThrow(/finish.*abandon/i);
  expect(await s.call({ action: "finish", token: result.token })).toEqual({
    status: "finished", slot: 1, round: 5, revision: result.revision,
  });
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

for (const source of ["direct result", "bridged call", "rejected call"]) {
  test(`${source} suppresses only this request through custom, synthetic and steering wakes`, async () => {
    const model = createMockModel({ id: "a", handler: { content: ["finding"] } });
    const s = await session({ "writer/one": "mock/a" }, [model], { "writer/one": "mock/a" });
    if (source === "direct result") {
      s.event.messages.push({ role: "toolResult", toolName: "audit_review",
        content: [{ type: "text", text: "private finding" }] } as never);
    } else if (source === "bridged call") {
      await s.review();
    } else {
      await expect(s.call({ action: "start" })).rejects.toThrow();
    }
    for (const wake of wakes) {
      s.event.messages.push({ ...wake, content: "resume", timestamp: 0 } as never);
      s.wake(wake);
      await s.settle();
      await s.background();
    }
    expect(s.prompts.filter(prompt => prompt.includes("current request"))).toEqual([]);
    expect(s.findings).toEqual([]);
    expect(model.calls).toHaveLength(source === "bridged call" ? 1 : 0);
    s.event.messages.push({ role: "user", content: "unrelated request", timestamp: 1 });
    await s.run();
    expect(s.findings).toHaveLength(1);
    expect(JSON.stringify(model.calls.at(-1)!.context)).not.toContain("private finding");
  });
}

test("schema rejection in the eval bridge suppresses only the current transcript", async () => {
  const model = createMockModel({ id: "a", handler: { content: ["finding"] } });
  const s = await session({ "writer/one": "mock/a" }, [model]);
  const statusEvents: JsStatusEvent[] = [];
  await expect(callSessionTool("audit_review", { action: "invalid", target: "private draft" }, {
    session: s.bridge, emitStatus: event => statusEvents.push(event),
  })).rejects.toThrow(/validation failed/i);
  s.event.messages.push({
    role: "toolResult", toolName: "eval", toolCallId: "cell", timestamp: 1, isError: false,
    content: [{ type: "text", text: "caught the error" }],
    details: { cells: [{ statusEvents }] },
  });
  expect(await s.headless("print")).toEqual({ response: undefined, stderr: "" });
  expect(model.calls).toHaveLength(0);

  s.nextRequest();
  s.event.messages.push({ role: "user", content: "unrelated request", timestamp: 2 }, {
    role: "toolResult", toolName: "eval", toolCallId: "other", timestamp: 3, isError: false,
    content: [{ type: "text", text: "audit_review" }],
    details: { cells: [{ statusEvents: [{ op: "log", text: "audit_review" }] }] },
  });
  expect((await s.headless("print")).response?.additionalContext).toContain("finding");
});

test("a truncated eval status log cannot rule out a rejected audit", async () => {
  const model = createMockModel({ id: "a", handler: { content: ["finding"] } });
  const s = await session({ "writer/one": "mock/a" }, [model]);
  s.event.messages.push({
    role: "toolResult", toolName: "eval", toolCallId: "cell", timestamp: 1, isError: false,
    content: [], details: { cells: [{ statusEventsElided: 1, statusEvents: [{ op: "read" }] }] },
  });
  await s.settle();
  await s.background();
  expect(model.calls).toHaveLength(0);
});

test("rejected audit suppresses print, but merely mentioning the tool does not", async () => {
  const model = createMockModel({ id: "a", handler: { content: ["finding"] } });
  const s = await session({ "writer/one": "mock/a" }, [model]);
  await expect(s.review({ target: "" })).rejects.toThrow();
  expect(await s.headless("print")).toEqual({ response: undefined, stderr: "" });
  expect(model.calls).toHaveLength(0);
  s.nextRequest();
  s.event.messages.push({ role: "user", content: "explain audit_review", timestamp: 2 });
  expect((await s.headless("print")).response?.additionalContext).toContain("finding");
});

test("only valid review fields and the current token can advance or close an audit", async () => {
  const model = createMockModel({ id: "a", handler: { content: ["checked"] } });
  const s = await session({ "writer/one": ["mock/a", "mock/missing"] }, [model]);
  for (const field of ["stage", "target", "evidence"]) await expect(s.review({ [field]: undefined })).rejects.toThrow();
  await expect(s.review({ token: "unexpected" })).rejects.toThrow();
  await expect(s.review({ feedback: "" })).rejects.toThrow();
  await expect(s.review({ reason: "wrong action" })).rejects.toThrow();
  const { token } = await s.review();
  await expect(s.review()).rejects.toThrow(/finish.*abandon/i);
  await expect(s.review({ token })).rejects.toThrow(/finish.*abandon/i);
  await expect(s.call({ action: "finish", token })).rejects.toThrow(/last slot/i);
  await expect(s.call({ action: "abandon", token, reason: " " })).rejects.toThrow();
  await expect(s.call({ action: "abandon", reason: "stop" })).rejects.toThrow();
  s.event.session_id = "other";
  await expect(s.call({ action: "abandon", token, reason: "stop" })).rejects.toThrow();
  s.event.session_id = "test";
  const last = await s.review({ action: "next", token, target: "new revision" });
  expect(last).toMatchObject({ status: "failed", slot: 2 });
  await expect(s.call({ action: "finish", token })).rejects.toThrow(/stale/);
  for (const field of ["stage", "target", "evidence", "feedback", "reason"]) {
    await expect(s.call({ action: "finish", token: last.token, [field]: "design" })).rejects.toThrow();
  }
  s.state.writer = false;
  s.state.settings = false;
  expect(await s.call({ action: "finish", token: last.token })).toEqual({
    status: "finished", slot: 2, round: last.round, revision: last.revision,
  });
  await expect(s.call({ action: "finish", token: last.token })).rejects.toThrow(/stale/);
  expect(model.calls).toHaveLength(1);
  s.state.writer = s.state.settings = true;
  expect((await s.review()).slot).toBe(1);
});

test("a cancelled followup preserves the open token across user input for reasoned abandonment", async () => {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const model = createMockModel({ id: "a", handler: { content: ["checked"] } });
  const s = await session({}, [model], { "writer/one": ["mock/a", "mock/a"] });
  const first = await s.review();
  const close = { action: "abandon", token: first.token, reason: "superseded document" };
  s.state.auth = async () => { started.resolve(); await gate.promise; };
  const cancel = new AbortController();
  const pending = s.review({ action: "followup", token: first.token, feedback: "retry" }, cancel.signal);
  await started.promise;
  await expect(s.call(close)).rejects.toThrow(/pending/);
  cancel.abort();
  await expect(pending).rejects.toThrow();
  s.nextRequest();
  await expect(s.review()).rejects.toThrow(/finish.*abandon/i);
  s.state.ui = false;
  await expect(s.call({ ...close, target: "unwanted" })).rejects.toThrow();
  expect(await s.call(close)).toEqual({ status: "abandoned", slot: 1, round: 1, revision: first.revision });
  await expect(s.call(close)).rejects.toThrow(/stale/);
  expect(model.calls).toHaveLength(1);
  s.state.ui = true;
  s.state.auth = async () => {};
  const next = await s.review();
  gate.resolve();
  await setImmediate();
  expect(model.calls).toHaveLength(2);
  expect((await s.call({ ...close, token: next.token })).status).toBe("abandoned");
});

test("branching drops the old audit and allows transcript review and a new audit", async () => {
  const model = createMockModel({ id: "a", handler: { content: ["finding"] } });
  const s = await session({ "writer/one": "mock/a" }, [model]);
  const old = await s.review();
  s.event.session_id = "branch";
  s.reset("session_branch");
  await s.settle();
  await s.background();
  expect(s.findings).toHaveLength(1);
  await expect(s.call({ action: "finish", token: old.token })).rejects.toThrow(/stale/);
  expect((await s.review()).slot).toBe(1);
});

for (const reset of ["session_clear", "session_switch", "session_branch", "session_shutdown"]) {
  test(`${reset} invalidates the cursor and late audit work even at the same session ID`, async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const gate = Promise.withResolvers<void>();
    const model = createMockModel({ id: "a", handler: async (context, options) => {
      if (context.messages.length > 1) {
        started.resolve(options!.signal!);
        await gate.promise;
      }
      return { content: ["checked"] };
    } });
    const s = await session({ "writer/one": "mock/a" }, [model]);
    const { token } = await s.review();
    const followup = { action: "followup", token, feedback: "retry" };
    const pending = s.review(followup);
    const signal = await started.promise;
    s.reset(reset);
    gate.resolve();
    await expect(pending).rejects.toThrow();
    expect(signal.aborted).toBeTrue();
    await s.settle();
    await s.background();
    expect(s.findings).toHaveLength(1);
    await expect(s.review(followup)).rejects.toThrow(/stale/);
    expect((await s.review()).slot).toBe(1);
  });
}

test("same-ID clear blocks late interactive delivery and allows a new review", async () => {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const model = createMockModel({ id: "a", handler: async () => {
    started.resolve();
    await gate.promise;
    return { content: ["finding"] };
  } });
  const s = await session({ "writer/one": "mock/a" }, [model]);
  await s.settle();
  const pending = s.background();
  await started.promise;
  s.reset("session_clear");
  gate.resolve();
  await pending;
  expect(s.findings).toEqual([]);
  await s.settle();
  await s.background();
  expect(s.findings).toHaveLength(1);
});
