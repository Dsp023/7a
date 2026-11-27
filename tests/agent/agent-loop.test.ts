import { describe, expect, it, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { AgentLoop } from "../../src/agent/agent-loop.js";
import { MockLLMProvider } from "../../src/llm/mock.provider.js";
import { LaneQueue } from "../../src/queue/lane-queue.js";
import { ToolRegistry } from "../../src/tools/tool-registry.js";
import { get_current_time } from "../../src/tools/builtins/get-current-time.tool.js";
import { Tool } from "../../src/tools/tool.interface.js";
import { AuditLogService } from "../../src/workspace/audit-log.js";
import { TranscriptService } from "../../src/workspace/transcript.js";

describe("AgentLoop (End-to-End)", () => {
  let tempDir: string;
  let transcript: TranscriptService;
  let auditlog: AuditLogService;
  let queue: LaneQueue;
  let registry: ToolRegistry;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-agent-test-"));
    transcript = new TranscriptService(path.join(tempDir, "sessions"));
    auditlog = new AuditLogService(path.join(tempDir, "audit.jsonl"));
    queue = new LaneQueue();
    registry = new ToolRegistry();
    registry.register(get_current_time);
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("1. Milestone 1: executes get_current_time, logs to JSONL in strict order, and returns final answer", async () => {
    const llm = new MockLLMProvider([
      {
        type: "tool_calls",
        calls: [{ id: "call_1", name: "get_current_time", arguments: {} }],
        usage: { inputTokens: 100, outputTokens: 20 },
      },
      {
        type: "final",
        content: "It is currently 2026.",
        usage: { inputTokens: 140, outputTokens: 15 },
      },
    ]);

    const agent = new AgentLoop({ llm, registry, queue, transcript, auditlog });
    const result = await agent.runTurn("s_01", "What time is it?");

    expect(result.success).toBe(true);
    expect(result.message).toBe("It is currently 2026.");
    expect(result.iterations).toBe(2);

    // Verify exact transcript order: user -> assistant(toolCalls) -> tool -> assistant(final)
    const history = await transcript.read("s_01");
    expect(history).toHaveLength(4);
    expect(history[0]?.role).toBe("user");
    expect(history[1]?.role).toBe("assistant");
    expect(history[1]?.toolCalls).toHaveLength(1);
    expect(history[2]?.role).toBe("tool");
    expect(history[2]?.toolCallId).toBe("call_1");
    expect(history[3]?.role).toBe("assistant");
    expect(history[3]?.content).toBe("It is currently 2026.");

    // Verify audit log events
    const audits = await auditlog.readRecent();
    const events = audits.map((a) => a.event);
    expect(events).toContain("agent_started");
    expect(events).toContain("tool_completed");
    expect(events).toContain("agent_completed");
  });

  it("2. turns unknown tool errors into observations so the LLM can recover", async () => {
    const llm = new MockLLMProvider([
      {
        type: "tool_calls",
        calls: [{ id: "call_bad", name: "hack_nasa", arguments: {} }],
        usage: { inputTokens: 50, outputTokens: 10 },
      },
      {
        type: "final",
        content: "Sorry, that tool does not exist.",
        usage: { inputTokens: 80, outputTokens: 12 },
      },
    ]);

    const agent = new AgentLoop({ llm, registry, queue, transcript, auditlog });
    const result = await agent.runTurn("s_02", "Do something impossible");

    expect(result.success).toBe(true);
    expect(result.message).toBe("Sorry, that tool does not exist.");

    const history = await transcript.read("s_02");
    expect(history[2]?.role).toBe("tool");
    expect(history[2]?.content).toContain("Unknown or disallowed tool: hack_nasa");
  });

  it("3. halts execution when RepeatDetector detects 3 identical calls", async () => {
    const llm = new MockLLMProvider([
      {
        type: "tool_calls",
        calls: [{ id: "c1", name: "get_current_time", arguments: {} }],
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      {
        type: "tool_calls",
        calls: [{ id: "c2", name: "get_current_time", arguments: {} }],
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      {
        type: "tool_calls",
        calls: [{ id: "c3", name: "get_current_time", arguments: {} }],
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    ]);

    const agent = new AgentLoop({ llm, registry, queue, transcript, auditlog });
    const result = await agent.runTurn("s_03", "Loop forever");

    expect(result.success).toBe(false);
    expect(result.error).toBe("REPEATED_TOOL_LOOP");
    expect(result.iterations).toBe(3);
  });

  it("4. catches slow tools with TOOL_TIMEOUT and feeds it back as an observation", async () => {
    const slowTool: Tool = {
      name: "slow_tool",
      description: "Simulates a hanging tool",
      schema: z.object({}),
      permission: "LOW",
      timeoutMs: 25,
      idempotent: true,
      async execute() {
        await new Promise((r) => setTimeout(r, 100));
        return { success: true };
      },
    };
    registry.register(slowTool);

    const llm = new MockLLMProvider([
      {
        type: "tool_calls",
        calls: [{ id: "c_slow", name: "slow_tool", arguments: {} }],
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      {
        type: "final",
        content: "The tool timed out, stopping gracefully.",
        usage: { inputTokens: 20, outputTokens: 10 },
      },
    ]);

    const agent = new AgentLoop({ llm, registry, queue, transcript, auditlog });
    const result = await agent.runTurn("s_04", "Run slow tool");

    expect(result.success).toBe(true);
    const history = await transcript.read("s_04");
    expect(history[2]?.content).toContain("TOOL_TIMEOUT");
  });
});