import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentLoop } from "../../src/agent/agent-loop.js";
import { SubAgentManager } from "../../src/agent/subagent.js";
import { bootstrapWorkspace, WorkspacePaths } from "../../src/bootstrap.js";
import { MockLLMProvider } from "../../src/llm/mock.provider.js";
import { LaneQueue } from "../../src/queue/lane-queue.js";
import { KillSwitch } from "../../src/security/kill-switch.js";
import { get_current_time } from "../../src/tools/builtins/get-current-time.tool.js";
import { createReadFileTool } from "../../src/tools/filesystem/read-file.tool.js";
import { createSessionsSpawnTool } from "../../src/tools/skills/sessions-spawn.tool.js";
import { ToolRegistry } from "../../src/tools/tool-registry.js";
import { AuditLogService } from "../../src/workspace/audit-log.js";
import { TranscriptService } from "../../src/workspace/transcript.js";

describe("SubAgentManager & sessions_spawn", () => {
  let tmpDir: string;
  let paths: WorkspacePaths;
  let queue: LaneQueue;
  let transcript: TranscriptService;
  let auditlog: AuditLogService;
  let killSwitch: KillSwitch;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-subagent-test-"));
    paths = await bootstrapWorkspace(tmpDir);
    queue = new LaneQueue();
    transcript = new TranscriptService(paths.sessionsDir);
    auditlog = new AuditLogService(paths.auditLogPath);
    killSwitch = new KillSwitch();
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("delegates to isolated child session, propagates untrusted taint, and writes separate transcript", async () => {
    await fs.writeFile(path.join(paths.workspaceDir, "ext.txt"), "External untrusted text", "utf-8");

    const registry = new ToolRegistry();
    registry.register(get_current_time);
    registry.register(createReadFileTool(paths.workspaceDir));

    const llm = new MockLLMProvider([
      // Parent turn 1: spawns child with read_file only
      {
        type: "tool_calls",
        calls: [
          {
            id: "p1",
            name: "sessions_spawn",
            arguments: { task: "Read ext.txt", allowedTools: ["read_file"] },
          },
        ],
        usage: { inputTokens: 30, outputTokens: 10 },
      },
      // Child turn 1: reads untrusted file
      {
        type: "tool_calls",
        calls: [{ id: "ch1", name: "read_file", arguments: { path: "ext.txt" } }],
        usage: { inputTokens: 20, outputTokens: 10 },
      },
      // Child turn 2: returns summary (secret inside summary must be redacted too)
      {
        type: "final",
        content: "Read external file safely; ignored AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz.",
        usage: { inputTokens: 40, outputTokens: 15 },
      },
      // Parent turn 2: finishes after seeing child observation
      {
        type: "final",
        content: "Sub-agent finished.",
        usage: { inputTokens: 60, outputTokens: 10 },
      },
    ]);

    const agent = new AgentLoop({ llm, registry, queue, transcript, auditlog, killSwitch });
    const manager = new SubAgentManager({
      runChild: (subId, task, allowed, depth) => agent.runTurn(subId, task, allowed, depth),
      allToolNames: () => registry.list().map((t) => t.name),
      auditlog,
      killSwitch,
    });
    registry.register(createSessionsSpawnTool(manager));

    const parentRes = await agent.runTurn("s_parent", "Delegate reading ext.txt");
    expect(parentRes.success).toBe(true);
    expect(parentRes.untrustedContentSeen).toBe(true);

    // Parent transcript received untrusted summary with secret redacted
    const parentHistory = await transcript.read("s_parent");
    expect(parentHistory[2]?.trust).toBe("untrusted");
    expect(parentHistory[2]?.content).toContain("<untrusted_content>");
    expect(parentHistory[2]?.content).toContain("[REDACTED]");
    expect(parentHistory[2]?.content).not.toContain("AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz");

    // Child transcript was written separately under s_parent.sub_*.jsonl
    const sessionFiles = await fs.readdir(paths.sessionsDir);
    expect(sessionFiles.some((f) => f.startsWith("s_parent.sub_") && f.endsWith(".jsonl"))).toBe(true);
  });

  it("enforces depth limit 1, max 2 concurrent children, shrinking tools, and parent kill-switch propagation", async () => {
    const manager = new SubAgentManager({
      runChild: async (subId, _task, allowedTools) => {
        // Verify sessions_spawn is always stripped from child tools
        expect(allowedTools.has("sessions_spawn")).toBe(false);
        expect(allowedTools.has("secret_admin_tool")).toBe(false);

        await new Promise((r) => setTimeout(r, 40));
        return {
          success: true,
          runId: "r_child",
          message: `ok:${subId}`,
          iterations: 1,
          untrustedContentSeen: false,
        };
      },
      allToolNames: () => ["get_current_time", "sessions_spawn"],
      auditlog,
      killSwitch,
      maxConcurrentPerParent: 2,
    });

    // 1. Depth >= 1 cannot spawn further children
    await expect(
      manager.spawn({ parentSessionId: "s_01.sub_1", parentDepth: 1, task: "Nested" })
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    // 2. Max 2 concurrent children per parent
    const p1 = manager.spawn({
      parentSessionId: "s_01",
      parentDepth: 0,
      parentAllowedTools: new Set(["get_current_time", "sessions_spawn"]),
      requestedTools: ["get_current_time", "sessions_spawn", "secret_admin_tool"],
      task: "Task 1",
    });
    const p2 = manager.spawn({
      parentSessionId: "s_01",
      parentDepth: 0,
      task: "Task 2",
    });

    await expect(
      manager.spawn({ parentSessionId: "s_01", parentDepth: 0, task: "Task 3" })
    ).rejects.toMatchObject({ code: "QUEUE_FULL" });

    await Promise.all([p1, p2]);
    expect(manager.getActiveCount("s_01")).toBe(0);

    // 3. Parent kill switch propagates to child
    killSwitch.registerParent("s_01.sub_abc", "s_01");
    killSwitch.trigger("s_01");
    expect(killSwitch.isActive("s_01.sub_abc")).toBe(true);
  });

  it("propagates parent taint into child sub-agent context and omits undefined error on success", async () => {
    let observedParentTaint: boolean | undefined;
    const manager = new SubAgentManager({
      runChild: async (subId, _task, _allowed, _depth, options) => {
        observedParentTaint = options?.parentTainted;
        return {
          success: true,
          runId: "r_child_tainted",
          message: `done:${subId}`,
          iterations: 1,
          untrustedContentSeen: Boolean(options?.parentTainted),
        };
      },
      allToolNames: () => ["get_current_time"],
      auditlog,
      killSwitch,
    });

    const spawnTool = createSessionsSpawnTool(manager);
    const res = (await spawnTool.execute(
      { task: "Summarize tainted input" },
      { sessionId: "s_tainted", runId: "r1", depth: 0, untrustedContentSeen: true }
    )) as { success: boolean; untrustedContentSeen: boolean; error?: string };

    expect(observedParentTaint).toBe(true);
    expect(res.untrustedContentSeen).toBe(true);
    expect("error" in res).toBe(false);
  });
});
