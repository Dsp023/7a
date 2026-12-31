import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootstrapWorkspace } from "../../src/bootstrap.js";
import {
  CliRuntimeContext,
  createCliContext,
  migrateLegacyEnvIfNeeded,
  runConfigCommand,
  runCronCliCommand,
  runDoctorCommand,
  runLaunchCommand,
  runLogsCommand,
  runMemoryCliCommand,
  runModelsCommand,
  runSessionsCommand,
  runSkillsCliCommand,
  runStatusCommand,
  suggestCommand,
} from "../../src/cli/commands.js";
import { AuditLogService } from "../../src/workspace/audit-log.js";
import { MemoryFileService } from "../../src/workspace/memory-file.js";
import { LaneQueue } from "../../src/queue/lane-queue.js";
import { TranscriptService } from "../../src/workspace/transcript.js";

describe("7A Terminal CLI Commands (7a launch suite)", () => {
  let tmpDir: string;
  let ctx: CliRuntimeContext;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-cli-cmd-"));
    const paths = await bootstrapWorkspace(tmpDir);
    ctx = createCliContext(paths);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("launch --baseline initializes ~/.7a/7a.json cleanly", async () => {
    const out = await runLaunchCommand(ctx, ["--baseline"]);
    expect(out).toContain("Baseline 7A config written");
    expect(await ctx.configService.exists()).toBe(true);
  });

  it("models set / list and config set / get manage multi-provider settings cleanly", async () => {
    await runLaunchCommand(ctx, ["--baseline"]);

    const setRes = await runModelsCommand(ctx, ["set", "anthropic/claude-3-7-sonnet-latest"]);
    expect(setRes).toContain("Primary model set to anthropic/claude-3-7-sonnet-latest");

    await runModelsCommand(ctx, ["fallbacks", "openai/gpt-4o", "ollama/llama3.2"]);

    await ctx.credentials.setApiKey("anthropic", "sk-ant-demo-9999");
    const listOut = await runModelsCommand(ctx, ["list"]);
    expect(listOut).toContain("Primary model:   anthropic/claude-3-7-sonnet-latest");
    expect(listOut).toContain("openai/gpt-4o, ollama/llama3.2");
    expect(listOut).toContain("sk-a...9999");
    expect(listOut).not.toContain("sk-ant-demo-9999");

    await runConfigCommand(ctx, ["set", "gateway.port", "8181"]);
    const cfgJson = JSON.parse(await runConfigCommand(ctx, ["get"]));
    expect(cfgJson.gateway.port).toBe(8181);
  });

  it("doctor diagnoses healthy mock config and flags missing API keys", async () => {
    await runModelsCommand(ctx, ["set", "mock/mock-v1"]);
    const okDoc = await runDoctorCommand(ctx);
    expect(okDoc.healthy).toBe(true);
    expect(okDoc.report).toContain("Gateway token: present");

    await runModelsCommand(ctx, ["set", "openai/gpt-4o"]);
    const missingKeyDoc = await runDoctorCommand(ctx);
    expect(missingKeyDoc.healthy).toBe(false);
    expect(missingKeyDoc.report).toContain("missing API key");
  });

  it("supports status, sessions, memory, skills approve/info, cron, and logs commands", async () => {
    await runLaunchCommand(ctx, ["--baseline"]);

    const mem = new MemoryFileService(ctx.paths, new LaneQueue());
    await mem.addFact({ text: "User prefers TypeScript CLI", category: "preference", importance: 8 });
    expect(await runMemoryCliCommand(ctx, ["index"])).toContain("Rebuilt index.sqlite with 1 facts");
    expect(await runMemoryCliCommand(ctx, ["search", "TypeScript"])).toContain("User prefers TypeScript CLI");

    const transcript = new TranscriptService(ctx.paths.sessionsDir);
    await transcript.append("s_cli", { sessionId: "s_cli", role: "user", content: "Hello 7A" });
    expect(await runSessionsCommand(ctx, ["list"])).toContain("s_cli");
    expect(await runSessionsCommand(ctx, ["show", "s_cli"])).toContain("Hello 7A");

    const skillDir = path.join(ctx.paths.skillsDir, "daily-brief");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: daily-brief\ndescription: Prepare morning summary\n---\nSummarize tasks.\n",
      "utf-8"
    );
    expect(await runSkillsCliCommand(ctx, ["list"])).toContain("unapproved");
    expect(await runSkillsCliCommand(ctx, ["approve", "daily-brief"])).toContain("Approved skill");
    expect(await runSkillsCliCommand(ctx, ["info", "daily-brief"])).toContain("verified");

    expect(
      await runCronCliCommand(ctx, ["add", "morning", "@every 30m", "Check", "schedule"])
    ).toContain("Scheduled job 'morning'");
    expect(await runCronCliCommand(ctx, ["list"])).toContain("@every 30m");

    const audit = new AuditLogService(ctx.paths.auditLogPath);
    await audit.append({ event: "agent_started", sessionId: "s_cli" });
    expect(await runLogsCommand(ctx, ["--tail", "5"])).toContain("agent_started");

    const statusJson = JSON.parse(await runStatusCommand(ctx, ["--json"]));
    expect(statusJson.memories).toBe(1);
    expect(statusJson.sessions).toBe(1);
  });

  it("migrates legacy .env values into 7a.json and credentials.json on first run", async () => {
    const migrated = await migrateLegacyEnvIfNeeded(ctx, {
      LLM_PROVIDER: "gemini",
      LLM_MODEL: "gemini-2.5-flash",
      LLM_API_KEY: "AIzaMigratedKey1234",
      GATEWAY_PORT: 7272,
      MONTHLY_BUDGET_INR: 200,
      DRY_RUN: false,
    });

    expect(migrated.agent.model.primary).toBe("gemini/gemini-2.5-flash");
    expect(migrated.gateway.port).toBe(7272);
    expect("budget" in migrated).toBe(false);
    expect(migrated.quota.dailyMaxTokens).toBeGreaterThan(0);
    expect(migrated.quota.perTurnMaxTokens).toBeGreaterThan(0);
    expect(migrated.quota.perTurnMaxSteps).toBeGreaterThan(0);
    expect(await ctx.credentials.getApiKey("gemini")).toBe("AIzaMigratedKey1234");
  });

  it("suggests closest CLI commands on common typos", () => {
    expect(suggestCommand("lanuch")).toBe("launch");
    expect(suggestCommand("staus")).toBe("status");
    expect(suggestCommand("telegran")).toBe("telegram");
    expect(suggestCommand("zzzzzzzzz")).toBeNull();
  });

  it("supports memory pending, approve, and reject subcommands", async () => {
    const mem = new MemoryFileService(ctx.paths, new LaneQueue());
    const [pendingA, pendingB] = await mem.appendPending([
      { text: "User works in UTC+05:30 timezone", category: "profile", importance: 7 },
      { text: "Temporary noise fact", category: "general", importance: 2 },
    ]);

    const pendingOut = await runMemoryCliCommand(ctx, ["pending"]);
    expect(pendingOut).toContain(pendingA!.id);
    expect(pendingOut).toContain("User works in UTC+05:30 timezone");
    expect(pendingOut).toContain(pendingB!.id);

    const approveOut = await runMemoryCliCommand(ctx, ["approve", pendingA!.id]);
    expect(approveOut).toContain(pendingA!.id);

    // Approved fact is now searchable in SQLite and listed in MEMORY.md
    expect(await runMemoryCliCommand(ctx, ["search", "timezone"])).toContain(
      "User works in UTC+05:30 timezone"
    );

    const rejectOut = await runMemoryCliCommand(ctx, ["reject", pendingB!.id]);
    expect(rejectOut).toContain(pendingB!.id);

    const afterOut = await runMemoryCliCommand(ctx, ["pending"]);
    expect(afterOut).not.toContain(pendingA!.id);
    expect(afterOut).not.toContain(pendingB!.id);
  });
});
