import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPlanTool } from "../../../src/tools/builtins/plan.tool.js";
import { createCodeAstTool } from "../../../src/tools/code/code-ast.tool.js";
import { createProcessTools } from "../../../src/tools/computer/process-manager.tool.js";

describe("AST Indexing, ReAct Planning & Background Process Tools", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-advanced-tools-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("manage_plan creates and updates multi-step ReAct task plans per session", async () => {
    const planTool = createPlanTool();
    expect(planTool.permission).toBe("LOW");

    const setRes = (await planTool.execute(
      {
        action: "set",
        goal: "Refactor API",
        steps: ["Inspect AST", "Edit handler", "Run tests"],
      },
      { sessionId: "s_plan", runId: "r1", depth: 0 }
    )) as { success: boolean; plan: { steps: Array<{ status: string }> } };

    expect(setRes.success).toBe(true);
    expect(setRes.plan.steps[0]?.status).toBe("in_progress");
    expect(setRes.plan.steps[1]?.status).toBe("pending");

    const updRes = (await planTool.execute(
      { action: "update", stepIndex: 0, status: "done", note: "AST mapped" },
      { sessionId: "s_plan", runId: "r2", depth: 0 }
    )) as { success: boolean; plan: { steps: Array<{ status: string; note?: string }> } };

    expect(updRes.success).toBe(true);
    expect(updRes.plan.steps[0]?.status).toBe("done");
    expect(updRes.plan.steps[0]?.note).toBe("AST mapped");
  });

  it("manage_plan persists to disk immutably and enforces step/title/goal limits", async () => {
    const storagePath = path.join(tmpDir, "plans.json");
    const planTool1 = createPlanTool({ storagePath });

    const setRes = (await planTool1.execute(
      {
        action: "set",
        goal: "Ship Phase 4",
        steps: ["Harden guards", "Add MCP client"],
      },
      { sessionId: "s_persist", runId: "r1", depth: 0 }
    )) as {
      success: boolean;
      plan: { goal: string; updatedAt: string; steps: Array<{ status: string; note?: string }> };
    };

    expect(setRes.success).toBe(true);
    const snapshotBefore = structuredClone(setRes.plan);

    const updRes = (await planTool1.execute(
      { action: "update", stepIndex: 0, status: "done", note: "Verified" },
      { sessionId: "s_persist", runId: "r2", depth: 0 }
    )) as {
      success: boolean;
      plan: { goal: string; updatedAt: string; steps: Array<{ status: string; note?: string }> };
    };

    expect(updRes.success).toBe(true);
    // Original returned plan object must remain unmutated
    expect(setRes.plan).toEqual(snapshotBefore);

    // Reload from a fresh instance backed by the same storagePath
    const planTool2 = createPlanTool({ storagePath });
    const getRes = (await planTool2.execute(
      { action: "get" },
      { sessionId: "s_persist", runId: "r3", depth: 0 }
    )) as {
      success: boolean;
      plan: { goal: string; steps: Array<{ status: string; note?: string }> } | null;
    };

    expect(getRes.success).toBe(true);
    expect(getRes.plan?.goal).toBe("Ship Phase 4");
    expect(getRes.plan?.steps[0]).toEqual(
      expect.objectContaining({ status: "done", note: "Verified" })
    );
    expect(getRes.plan?.steps[1]?.status).toBe("pending");

    // Enforce caps on steps, goal length, and step title length
    const tooManySteps = (await planTool2.execute(
      {
        action: "set",
        goal: "Too many",
        steps: Array.from({ length: 26 }, (_, i) => `Step ${i}`),
      },
      { sessionId: "s_limits", runId: "r4", depth: 0 }
    )) as { success: boolean; error?: string };
    expect(tooManySteps.success).toBe(false);

    const longGoal = (await planTool2.execute(
      { action: "set", goal: "g".repeat(301), steps: ["One"] },
      { sessionId: "s_limits", runId: "r5", depth: 0 }
    )) as { success: boolean; error?: string };
    expect(longGoal.success).toBe(false);

    const longStep = (await planTool2.execute(
      { action: "set", goal: "Valid goal", steps: ["s".repeat(201)] },
      { sessionId: "s_limits", runId: "r6", depth: 0 }
    )) as { success: boolean; error?: string };
    expect(longStep.success).toBe(false);
  });

  it("find_symbols parses TypeScript AST classes, methods, interfaces, and functions", async () => {
    const sampleTs = [
      "export interface UserRecord { id: string; }",
      "export class AuthService {",
      "  verifyToken(tok: string): boolean { return Boolean(tok); }",
      "}",
      "export const helperFn = (x: number) => x + 1;",
    ].join("\n");
    const filePath = path.join(tmpDir, "sample.ts");
    await fs.writeFile(filePath, sampleTs, "utf-8");

    const astTool = createCodeAstTool([tmpDir]);
    expect(astTool.permission).toBe("LOW");
    expect(astTool.returnUntrustedContent).toBe(true);

    const res = (await astTool.execute({ path: tmpDir })) as {
      success: boolean;
      symbols: Array<{ kind: string; name: string; exported: boolean }>;
    };

    expect(res.success).toBe(true);
    expect(res.symbols).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "interface", name: "UserRecord", exported: true }),
        expect.objectContaining({ kind: "class", name: "AuthService", exported: true }),
        expect.objectContaining({ kind: "method", name: "AuthService.verifyToken" }),
        expect.objectContaining({ kind: "function", name: "helperFn", exported: true }),
      ])
    );
  });

  it("manages background processes with log streaming and clean shutdown", async () => {
    const { tools, manager } = createProcessTools([tmpDir]);
    const runBg = tools.find((t) => t.name === "run_background")!;
    const checkBg = tools.find((t) => t.name === "check_processes")!;
    const stopBg = tools.find((t) => t.name === "stop_background")!;

    expect(runBg.permission).toBe("HIGH");
    expect(checkBg.permission).toBe("LOW");
    expect(stopBg.permission).toBe("MEDIUM");

    try {
      const startRes = (await runBg.execute({
        command: `node -e "console.log('bg_ready'); setTimeout(() => {}, 10000)"`,
        cwd: tmpDir,
      })) as { success: boolean; process: { id: string } };

      expect(startRes.success).toBe(true);
      const procId = startRes.process.id;

      // Poll briefly for PowerShell + child node stdout capture
      let logsRes: { success: boolean; logs: string[] } = { success: false, logs: [] };
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        logsRes = (await checkBg.execute({ id: procId })) as {
          success: boolean;
          logs: string[];
        };
        if (logsRes.logs.some((l) => l.includes("bg_ready"))) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(logsRes.success).toBe(true);
      expect(logsRes.logs.some((l) => l.includes("bg_ready"))).toBe(true);

      const stopRes = (await stopBg.execute({ id: procId })) as { success: boolean };
      expect(stopRes.success).toBe(true);
    } finally {
      await manager.stopAll();
    }
  }, 15_000);
});
