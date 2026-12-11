import { readFileSync } from "node:fs";
import type { OpenClawPluginApi as Api, PluginJsonValue } from "openclaw/plugin-sdk/plugin-entry";
import { expect, it, vi } from "vitest";
import plugin, { DEFAULT_REVIEW_INSTRUCTIONS, DELIVERY_PREFIX, formatTranscript } from "./index.js";

type Subscription = Parameters<Api["agent"]["events"]["registerAgentEventSubscription"]>[0];
type EventContext = Parameters<Subscription["handle"]>[1];
type Hook = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;
type ReviewConfig = {
  model?: string;
  thinking?: string;
  reviewInstructions?: string;
  everyTurns?: number;
  everyToolCalls?: number;
  everyMinutes?: number;
};
const key = "agent:main:main";
const usage = { inputTokens: 11, cacheReadTokens: 9, cacheWriteTokens: 3, outputTokens: 4 };
const routed = { kind: "inter_session", sourceTool: "sessions_send" };

async function startAdvisor(everyToolCalls = 1, reply = "NO_CHANGE", runTrigger = "user") {
  const config: ReviewConfig = {};
  const contexts = new Map<string, PluginJsonValue>();
  const on = vi.fn<Api["on"]>();
  const subscribe = vi.fn<Api["agent"]["events"]["registerAgentEventSubscription"]>();
  const registerService = vi.fn<Api["registerService"]>();
  const registerRuntimeLifecycle = vi.fn<Api["registerRuntimeLifecycle"]>();
  const forkSession = vi
    .fn<Api["runtime"]["subagent"]["forkSession"]>()
    .mockResolvedValue({ text: reply, usage });
  const getSessionMessages = vi
    .fn<Api["runtime"]["subagent"]["getSessionMessages"]>()
    .mockResolvedValue({ messages: [] });
  const complete = vi
    .fn<
      (
        p: Parameters<Api["runtime"]["llm"]["complete"]>[0],
      ) => Promise<{ text: string; stopReason?: string; usage?: typeof usage }>
    >()
    .mockResolvedValue({ text: reply, usage });
  const normalizeThinkingLevel = vi.fn<Api["runtime"]["agent"]["normalizeThinkingLevel"]>();
  const steer = vi
    .fn<Api["session"]["workflow"]["steerActiveRun"]>()
    .mockResolvedValue({ steered: true });
  const info = vi.fn(),
    warn = vi.fn();
  const api = {
    on,
    registerService,
    registerRuntimeLifecycle,
    logger: { info, warn },
    agent: { events: { registerAgentEventSubscription: subscribe } },
    session: { workflow: { steerActiveRun: steer } },
    pluginConfig: { everyToolCalls, everyMinutes: 0 },
    runtime: {
      subagent: { forkSession, getSessionMessages },
      llm: { complete },
      agent: { normalizeThinkingLevel },
      config: { current: () => ({ plugins: { entries: { advisor: { config } } } }) },
    },
    runContext: {
      setRunContext: ({
        runId,
        namespace,
        value,
      }: {
        runId: string;
        namespace: string;
        value: PluginJsonValue;
      }) => contexts.set(runId + namespace, value),
      getRunContext: ({ runId, namespace }: { runId: string; namespace: string }) =>
        contexts.get(runId + namespace),
    },
  };
  plugin.register(api as unknown as Api);
  const service = registerService.mock.calls[0]?.[0];
  if (service && service.apiVersion !== 2) throw new Error("Expected service API v2");
  const tasks: (() => Promise<void>)[] = [];
  const scheduler = {
    signal: new AbortController().signal,
    schedule: ({ run }: { run: () => Promise<void> }) => tasks.push(run),
  };
  if (service) await service.start({ scheduler } as unknown as Parameters<typeof service.start>[0]);
  const flush = async () => {
    for (const task of tasks.splice(0)) await task();
  };
  const hook = (name: string, event: Record<string, unknown>, ctx: Record<string, unknown>) => {
    const handler = on.mock.calls.find(([n]) => n === name)?.[1] as Hook | undefined;
    return handler?.(event, ctx);
  };
  const admit = (
    runId = "run-1",
    trigger = "user",
    sessionKey = key,
    agentId?: string,
    cleanedBody = "Current request",
  ) => hook("before_agent_reply", { cleanedBody }, { runId, trigger, sessionKey, agentId });
  const provenance = (inputProvenance: Record<string, unknown>, runId = "run-1") =>
    hook("before_prompt_build", {}, { runId, inputProvenance });
  const send = async (
    stream: "tool" | "lifecycle" | "codex_app_server.item",
    phase: string,
    data: Record<string, unknown> = {},
    reviews?: number,
    runId = "run-1",
  ) => {
    await subscribe.mock.calls[0]?.[0].handle(
      { runId, seq: 1, ts: Date.now(), stream, data: { phase, ...data } },
      {
        getRunContext: ((namespace: string) =>
          contexts.get(runId + namespace)) as EventContext["getRunContext"],
        setRunContext: (namespace, value) => contexts.set(runId + namespace, value),
        clearRunContext: (namespace) => {
          contexts.delete(runId + namespace);
        },
      },
    );
    if (reviews !== undefined) {
      await flush();
      expect(forkSession).toHaveBeenCalledTimes(reviews);
    }
  };
  let calls = 0;
  const tool = async (reviews?: number, runId = "run-1") => {
    const toolCallId = `call-${++calls}`;
    await send("tool", "start", { toolCallId }, undefined, runId);
    await send("tool", "result", { toolCallId }, reviews, runId);
  };
  const startRun = async (runId = "run-1", trigger = "user") => {
    await admit(runId, trigger);
    await send("lifecycle", "start", {}, undefined, runId);
  };
  await startRun("run-1", runTrigger);
  return {
    config,
    getSessionMessages,
    complete,
    normalizeThinkingLevel,
    forkSession,
    steer,
    warn,
    info,
    service,
    send,
    flush,
    admit,
    provenance,
    startRun,
    tool,
    lifecycle: registerRuntimeLifecycle.mock.calls[0]?.[0],
  };
}
it("reviews complete tools at the threshold, rechecking queued and native calls", async () => {
  const run = await startAdvisor(2, "CORRECTION\nStop polling.");
  await run.tool(0);
  await run.tool();
  await run.send("tool", "start", { toolCallId: "late" }, 0);
  await run.send("tool", "result", { toolCallId: "late" }, 1);
  expect(run.forkSession).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      sessionKey: "agent:main:main",
      message: expect.stringContaining(DEFAULT_REVIEW_INSTRUCTIONS),
    }),
  );
  expect(run.steer).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ sessionKey: "agent:main:main", displayText: "Stop polling." }),
  );
  const native = { toolCallId: "item-1", itemId: "item-1" };
  await run.send("tool", "start", native);
  await run.tool(1);
  await run.send("tool", "result", native, 1);
  await run.send("codex_app_server.item", "completed", native, 2);
  // The same run's next review is told the delivered advice so it does not repeat it.
  expect(run.forkSession.mock.calls[1]?.[0].message).toContain('"Stop polling." Do not repeat it.');
  await run.admit("run-2");
  await run.tool(2, "run-2");
  await run.tool(3, "run-2");
  expect(run.forkSession.mock.calls[2]?.[0].message).not.toContain("Do not repeat it.");
});

it.each([
  ["custom_tool_call", "outer", "child"],
  ["function_call", "shared-id", "shared-id"],
])("settles %s after its child", async (call, outerId, childId) => {
  const run = await startAdvisor();
  await run.send("codex_app_server.item", "started", { itemId: outerId, type: call });
  await run.send("tool", "start", { toolCallId: childId, itemId: childId });
  await run.send(
    "codex_app_server.item",
    "completed",
    { itemId: childId, type: "commandExecution" },
    0,
  );
  await run.send(
    "codex_app_server.item",
    "completed",
    { itemId: outerId, type: `${call}_output` },
    1,
  );
});

it.each(["Looks fine to me.", "CORRECTION", "NO_CHANGE"])(
  "does not steer on a reply of %j",
  async (reply) => {
    const run = await startAdvisor(1, reply);
    await run.tool(1);
    expect(run.steer).not.toHaveBeenCalled();
  },
);

it.each([
  ["the effective tool policy restricts Codex native tools for this session", "tool_policy"],
  ["OpenClaw sandboxing is active for this session", "sandbox"],
  ["OpenClaw exec host=node is active for this session", "exec_host_node"],
  ["an unexpected failure occurred", undefined],
])("records an advisor outcome when the fork refuses: %s", async (cause, reason) => {
  const run = await startAdvisor();
  // The fork boundary returns plain Errors; Codex's side-question suite pins these sentences.
  run.forkSession.mockRejectedValue(
    new Error(`Codex-native /btw side-question mode is unavailable because ${cause}.`),
  );
  await run.tool(1);
  expect(run.warn).toHaveBeenCalledExactlyOnceWith(
    reason
      ? `advisor: review skipped for session agent:main:main: ${reason}`
      : `advisor: review failed for session agent:main:main: fork_failed: Codex-native /btw side-question mode is unavailable because ${cause}.`,
  );
  expect(run.steer).not.toHaveBeenCalled();
});

it("reviews subagent runs, ignores non-user runs and does not review at run end", async () => {
  const run = await startAdvisor(1, "NO_CHANGE", "cron");
  await run.tool();
  await run.send("lifecycle", "end", {}, 0);
  await run.admit("run-sub", "user", "agent:main:subagent:child");
  await run.tool(1, "run-sub");
  expect(run.forkSession.mock.calls[0]?.[0].sessionKey).toBe("agent:main:subagent:child");
  await run.startRun("run-2");
  await run.send("lifecycle", "end", {}, 1, "run-2");
});

it.each(["run_end", "run_aborted"])("cancels in-flight reviews at run end (%s)", async (reason) => {
  const run = await startAdvisor(1, "CORRECTION\nStop.");
  run.forkSession.mockImplementation(
    ({ signal }) =>
      new Promise((_, reject) => {
        signal?.addEventListener("abort", reject);
      }),
  );
  await run.tool();
  const review = run.flush();
  await vi.waitFor(() => expect(run.forkSession).toHaveBeenCalledOnce());
  await run.send("lifecycle", "end", { aborted: reason === "run_aborted" });
  await review;
  // The reason proves the run end aborted it; the cancelled path returns before any steer.
  const cancelled = `review cancelled for session agent:main:main: reason=${reason} runningMs=`;
  expect(run.info).toHaveBeenLastCalledWith(expect.stringMatching(`^advisor: ${cancelled}\\d+$`));
  expect(run.warn).not.toHaveBeenCalled();
});

it("stays registered with a startup warning when all triggers are 0 and activates dynamically", async () => {
  const run = await startAdvisor(0);
  expect(run.service).toBeDefined();
  expect(run.warn).toHaveBeenCalledOnce();
  await run.tool(0);
  run.config.everyTurns = 1;
  await run.tool(1);
});

it("ignores thinking and avoids transcript reads on a blank model", async () => {
  const run = await startAdvisor();
  Object.assign(run.config, { model: "   ", thinking: "high" });
  await run.tool(1);
  expect(run.getSessionMessages).not.toHaveBeenCalled();
  expect(run.normalizeThinkingLevel).not.toHaveBeenCalled();
  expect(run.complete).not.toHaveBeenCalled();
  expect(run.info).toHaveBeenCalledWith(
    `advisor: review usage for session ${key}: input=11 cacheRead=9 cacheWrite=3 output=4`,
  );
});

it.each([
  ["agent:derived:thread", "explicit", "explicit"],
  ["agent:derived:thread", undefined, "derived"],
])(
  "reviews %s as %s, using fresh settings and the last delivered correction",
  async (sessionKey, explicit, expected) => {
    const run = await startAdvisor();
    await run.admit("cli", "user", sessionKey, explicit, "Fix the parser.");
    run.getSessionMessages.mockResolvedValue({
      messages: [{ role: "user", content: "Prior message" }],
    });
    Object.assign(run.config, {
      model: "  provider/first  ",
      thinking: "minimal",
      reviewInstructions: "First guidance",
    });
    run.normalizeThinkingLevel.mockReturnValue("low");
    run.complete.mockResolvedValueOnce({ text: "CORRECTION\nCheck the trace.", usage });
    await run.tool(0, "cli");
    const first = run.complete.mock.calls[0][0];
    expect(run.normalizeThinkingLevel).toHaveBeenCalledWith("minimal");
    expect(run.getSessionMessages).toHaveBeenCalledWith({ sessionKey, limit: 300 });
    expect(first).toEqual({
      model: "provider/first",
      agentId: expected,
      reasoning: "low",
      systemPrompt: expect.stringContaining("First guidance"),
      messages: [{ role: "user", content: expect.stringContaining("Fix the parser.") }],
      signal: expect.any(AbortSignal),
      purpose: "advisor review",
    });
    expect(first.messages[0].content).toContain("USER: Prior message");
    expect(run.steer).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sessionKey,
        text: DELIVERY_PREFIX + "\n\nCheck the trace.",
        displayText: "Check the trace.",
      }),
    );
    expect(run.info).toHaveBeenCalledWith(
      `advisor: review usage for session ${sessionKey}: input=11 cacheRead=9 cacheWrite=3 output=4 model=provider/first`,
    );
    Object.assign(run.config, { model: "provider/second", reviewInstructions: "Second guidance" });
    delete run.config.thinking;
    run.normalizeThinkingLevel.mockReturnValue(undefined);
    await run.tool(0, "cli");
    const second = run.complete.mock.calls[1][0];
    expect(second.model).toBe("provider/second");
    expect(second).not.toHaveProperty("reasoning");
    expect(second.systemPrompt).toContain("Second guidance");
    expect(second.systemPrompt).toContain('"Check the trace." Do not repeat it.');
    expect(run.steer).toHaveBeenCalledTimes(1);
    delete run.config.model;
    await run.tool(1, "cli");
    expect(run.forkSession.mock.calls[0][0].message).toContain(
      '"Check the trace." Do not repeat it.',
    );
  },
);

it("skips independent review when the session has no attributable agent", async () => {
  const run = await startAdvisor();
  run.config.model = "provider/model";
  await run.admit("unknown", "user", "custom");
  await run.tool(0, "unknown");
  expect(run.complete).not.toHaveBeenCalled();
  expect(run.warn).toHaveBeenCalledWith(
    "advisor: review failed for session custom: review_model_failed (provider/model): Advisor review requires the admitted agent identity",
  );
});

it.each(["hook", "history"])("skips sessions_send based on %s", async (source) => {
  const run = await startAdvisor();
  run.config.model = "provider/model";
  if (source === "hook") await run.provenance(routed);
  else
    run.getSessionMessages.mockResolvedValue({
      messages: [
        { role: "user", provenance: routed },
        { role: "assistant", content: "ok" },
      ],
    });
  await run.tool(0);
  expect(run.complete).not.toHaveBeenCalled();
  expect(run.getSessionMessages).toHaveBeenCalledTimes(source === "hook" ? 0 : 1);
  expect(run.info).toHaveBeenCalledWith(
    `advisor: skipped review for session ${key}: sessions_send turn`,
  );
});

it("uses current hook provenance ahead of a stale routed message", async () => {
  const run = await startAdvisor();
  run.config.model = "provider/model";
  await run.provenance({ kind: "external_user" });
  run.getSessionMessages.mockResolvedValue({ messages: [{ role: "user", provenance: routed }] });
  await run.tool(0);
  expect(run.complete).toHaveBeenCalledOnce();
});

it.each(["rejected", "error", "aborted", "timeout"])(
  "logs %s without retrying with a fork",
  async (mode) => {
    const run = await startAdvisor();
    run.config.model = "provider/model";
    if (mode === "rejected")
      run.complete.mockRejectedValue(
        new Error(
          "Codex-native /btw side-question mode is unavailable because OpenClaw sandboxing is active for this session.",
        ),
      );
    else if (mode === "timeout")
      run.complete.mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    else run.complete.mockResolvedValue({ text: "CORRECTION\nIgnore.", stopReason: mode });
    await run.tool(0);
    const expectedDetail =
      mode === "rejected"
        ? ": Codex-native /btw side-question mode is unavailable because OpenClaw sandboxing is active for this session."
        : ": Review model did not complete successfully";
    expect(run.warn).toHaveBeenCalledExactlyOnceWith(
      `advisor: review failed for session ${key}: ${mode === "timeout" ? "timeout" : `review_model_failed (provider/model)${expectedDetail}`}`,
    );
    expect(run.steer).not.toHaveBeenCalled();
  },
);

it.each(["history", "completion"])(
  "honors cancellation even when %s resolves successfully",
  async (stage) => {
    const run = await startAdvisor();
    run.config.model = "provider/model";
    const waiting = Promise.withResolvers<void>();
    if (stage === "history")
      run.getSessionMessages.mockImplementation(async () => {
        await waiting.promise;
        return { messages: [] };
      });
    else
      run.complete.mockImplementation(async () => {
        await waiting.promise;
        return { text: "CORRECTION\nIgnore." };
      });
    await run.tool();
    const review = run.flush();
    await vi.waitFor(() =>
      expect(stage === "history" ? run.getSessionMessages : run.complete).toHaveBeenCalledOnce(),
    );
    await run.startRun("next");
    waiting.resolve();
    await review;
    expect(run.info).toHaveBeenCalledWith(
      expect.stringMatching(/reason=new_user_turn runningMs=\d+$/),
    );
    expect(run.complete).toHaveBeenCalledTimes(stage === "history" ? 0 : 1);
    expect(run.warn).not.toHaveBeenCalled();
    expect(run.steer).not.toHaveBeenCalled();
    expect(run.forkSession).not.toHaveBeenCalled();
  },
);

it("formats and clips transcript fields, including nested tool receipts", () => {
  const long = "x".repeat(8000);
  const clipped = (length: number) => "x".repeat(length - " [truncated]".length) + " [truncated]";
  const textBlock = (text: string) => ({ type: "text", text });
  const transcript = formatTranscript(
    [
      null,
      { role: "user", content: [textBlock(long)] },
      {
        role: "assistant",
        content: [
          textBlock(long),
          { type: "thinking", thinking: "private thought" },
          { type: "toolCall", name: long, arguments: long },
        ],
      },
      { role: "toolResult", toolName: "shell", content: [textBlock("ok")] },
      { role: "toolResult", toolName: long, isError: true, content: long },
      {
        customType: "openclaw.nested-tool.v1",
        details: { toolName: long, input: long, result: { content: [textBlock(long)] } },
      },
    ],
    long,
  );
  expect(transcript.split("\n")).toEqual([
    "Current request (data):",
    clipped(6000),
    "Recent conversation transcript (data, oldest first):",
    "<<<",
    "USER: [current request above]",
    "ASSISTANT: " + clipped(2000),
    "TOOL CALL " + clipped(100) + ": " + clipped(600),
    "TOOL RESULT shell: ok",
    "TOOL RESULT " + clipped(100) + " (error): " + clipped(1200),
    "NESTED CALL " + clipped(100) + ": " + clipped(300) + " -> " + clipped(600),
    ">>>",
  ]);
});

it("fits the request, first user, omission count and newest complete entries in 60,000 characters", () => {
  const messages = [
    { role: "assistant", content: "before user" },
    { role: "user", content: "original" },
    ...Array.from({ length: 298 }, (_, i) => ({
      role: "assistant",
      content: i + " " + "a".repeat(2900),
    })),
  ];
  const transcript = formatTranscript(messages, "z".repeat(7000));
  expect(transcript.length).toBeLessThanOrEqual(60000);
  expect(transcript).toContain("z".repeat(5988) + " [truncated]");
  expect(transcript).toContain("\nUSER: original\n");
  const kept = transcript.match(/^ASSISTANT:/gm)?.length ?? 0;
  expect(transcript).toContain(`[... ${299 - kept} earlier entries omitted ...]`);
  expect(transcript).not.toContain("ASSISTANT: 0 ");
  expect(transcript).toContain("ASSISTANT: 297 ");
  expect(transcript.endsWith(" [truncated]\n>>>")).toBe(true);
});

it("excludes nested Code Mode calls from counts while waiting for them to settle", async () => {
  const run = await startAdvisor(2);
  run.config.everyTurns = 2;
  // Round 1: 1 outer call + 3 nested child calls => 1 toolCall, 1 turn (not 4).
  await run.send("tool", "start", { toolCallId: "outer-1" });
  await run.send("tool", "start", { toolCallId: "child-1", parentToolCallId: "outer-1" });
  await run.send("tool", "start", { toolCallId: "child-2", parentToolCallId: "outer-1" });
  await run.send("tool", "start", { toolCallId: "child-3", parentToolCallId: "outer-1" });
  await run.send("tool", "result", { toolCallId: "child-1", parentToolCallId: "outer-1" }, 0);
  await run.send("tool", "result", { toolCallId: "child-2", parentToolCallId: "outer-1" }, 0);
  await run.send("tool", "result", { toolCallId: "outer-1" }, 0);
  // child-3 is still pending, so round 1 has not settled yet.
  await run.send("tool", "result", { toolCallId: "child-3", parentToolCallId: "outer-1" }, 0);
  // Round 2: outer + 1 nested child => hits 2 turns / 2 toolCalls only after both settle.
  await run.send("tool", "start", { toolCallId: "outer-2" });
  await run.send("tool", "start", { toolCallId: "child-4", parentToolCallId: "outer-2" });
  await run.send("tool", "result", { toolCallId: "outer-2" }, 0);
  await run.send("tool", "result", { toolCallId: "child-4", parentToolCallId: "outer-2" }, 1);
});

it("counts concurrent top-level tools as one turn and races all three triggers with synchronized reset", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-12-12T00:00:00Z"));
    const run = await startAdvisor(0);
    run.config.everyTurns = 2;
    run.config.everyToolCalls = 4;
    run.config.everyMinutes = 5;

    // Batch 1: 3 concurrent top-level calls => 1 turn, 3 toolCalls (below all thresholds).
    await run.send("tool", "start", { toolCallId: "b1-1" });
    await run.send("tool", "start", { toolCallId: "b1-2" });
    await run.send("tool", "start", { toolCallId: "b1-3" });
    await run.send("tool", "result", { toolCallId: "b1-1" }, 0);
    await run.send("tool", "result", { toolCallId: "b1-2" }, 0);
    await run.send("tool", "result", { toolCallId: "b1-3" }, 0);

    // Batch 2: 1 top-level call => hits everyTurns=2 AND everyToolCalls=4 -> review 1 & resets all 3.
    await run.tool(1);

    // After reset: 1 turn with 1 toolCall must NOT trigger yet.
    await run.tool(1);

    // Advance 5 minutes: next tool call triggers via everyMinutes=5 -> review 2 & resets turns/toolCalls/since.
    vi.advanceTimersByTime(5 * 60_000);
    await run.tool(2);

    // Immediately after time-based reset, 1 more turn with 1 toolCall must NOT trigger yet.
    await run.tool(2);
    // 2nd turn after reset hits everyTurns=2 -> review 3.
    await run.tool(3);
  } finally {
    vi.useRealTimers();
  }
});

it("resets counters on a new user turn and releases session state on lifecycle end", async () => {
  const run = await startAdvisor(2);
  run.config.everyTurns = 2;
  // Run 1: 1 tool call (below threshold of 2).
  await run.tool(0);
  await run.send("lifecycle", "end", {}, 0);
  // Run 2 on the same session starts from 0, so 1 tool call does not trigger.
  await run.startRun("run-2");
  await run.tool(0, "run-2");
  await run.tool(1, "run-2");
});

it("evicts oldest idle session while preserving sessions with pending tools", async () => {
  const run = await startAdvisor(1);
  // Start with run-1 ended so the map starts empty.
  await run.send("lifecycle", "end", {}, 0);
  // Session 0: has an in-flight tool (must NOT be evicted).
  await run.admit("cap-0", "user", "agent:main:session-0");
  await run.send("lifecycle", "start", {}, undefined, "cap-0");
  await run.send("tool", "start", { toolCallId: "inflight-0" }, undefined, "cap-0");
  // Session 1: idle (no pending tools, no review) -> oldest evictable candidate.
  await run.admit("cap-1", "user", "agent:main:session-1");
  await run.send("lifecycle", "start", {}, undefined, "cap-1");
  // Fill remaining 498 slots (total = 500).
  for (let i = 2; i < 500; i++) {
    const runId = `cap-${i}`;
    await run.admit(runId, "user", `agent:main:session-${i}`);
    await run.send("lifecycle", "start", {}, undefined, runId);
  }
  // 501st session evicts idle session-1, NOT busy session-0.
  await run.admit("cap-500", "user", "agent:main:session-500");
  await run.send("lifecycle", "start", {}, undefined, "cap-500");
  // Evicted session-1 no longer triggers a review.
  await run.tool(0, "cap-1");
  // Busy session-0 was preserved and triggers its review when its pending tool completes.
  await run.send("tool", "result", { toolCallId: "inflight-0" }, 1, "cap-0");
  // Newly admitted session-500 is tracked and triggers its review.
  await run.tool(2, "cap-500");
});

it("enforces MAX_SESSIONS strictly by skipping tracking when all 500 sessions are busy", async () => {
  const run = await startAdvisor(1);
  await run.send("lifecycle", "end", {}, 0);
  for (let i = 0; i < 500; i++) {
    const runId = `busy-${i}`;
    await run.admit(runId, "user", `agent:main:busy-${i}`);
    await run.send("lifecycle", "start", {}, undefined, runId);
    await run.send("tool", "start", { toolCallId: `busy-call-${i}` }, undefined, runId);
  }
  // 501st session cannot evict any busy session, so it is not tracked.
  await run.admit("busy-500", "user", "agent:main:busy-500");
  await run.send("lifecycle", "start", {}, undefined, "busy-500");
  expect(run.warn).toHaveBeenCalledWith(
    "advisor: session capacity (500) reached; skipping tracking for session agent:main:busy-500",
  );
  await run.tool(0, "busy-500");
  // Existing busy session-0 remains intact and still triggers on completion.
  await run.send("tool", "result", { toolCallId: "busy-call-0" }, 1, "busy-0");
});

it("logs a warning without crashing when steerActiveRun rejects", async () => {
  const run = await startAdvisor(1, "CORRECTION\nStop looping.");
  run.steer.mockRejectedValueOnce(new Error("gateway\nbusy"));
  await run.tool(1);
  expect(run.warn).toHaveBeenCalledWith(
    `advisor: failed to steer active run for session ${key}: gateway busy`,
  );
  // Because steer failed, lastCorrection was not recorded and next review is not told to skip it.
  await run.tool(2);
  expect(run.forkSession.mock.calls[1]?.[0].message).not.toContain("Do not repeat it.");
});

it("keeps openclaw.plugin.json placeholder and config keys synchronized", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"),
  ) as {
    configGroups: Array<{ properties: string[] }>;
    configSchema: { properties: Record<string, unknown> };
    uiHints: Record<string, { placeholder?: string }>;
  };
  expect(manifest.uiHints.reviewInstructions?.placeholder).toBe(DEFAULT_REVIEW_INSTRUCTIONS);
  const schemaKeys = Object.keys(manifest.configSchema.properties).sort();
  const hintKeys = Object.keys(manifest.uiHints).sort();
  const groupKeys = manifest.configGroups.flatMap((group) => group.properties).sort();
  expect(hintKeys).toEqual(schemaKeys);
  expect(groupKeys).toEqual(schemaKeys);
});
