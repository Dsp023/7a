// src/index.ts
import fs from "node:fs/promises";
import { env } from "./config/env.js";
import { bootstrapWorkspace } from "./bootstrap.js";
import { LaneQueue } from "./queue/lane-queue.js";
import { TranscriptService } from "./workspace/transcript.js";
import { AuditLogService } from "./workspace/audit-log.js";
import { ToolRegistry } from "./tools/tool-registry.js";
import { get_current_time } from "./tools/builtins/get-current-time.tool.js";
import { MockLLMProvider } from "./llm/mock.provider.js";
import { AgentLoop } from "./agent/agent-loop.js";
import { GatewayServer } from "./daemon/gateway.js";
import { CliChannel } from "./channels/cli.channel.js";
import { MemoryFileService } from "./workspace/memory-file.js";
import { SqliteIndexService } from "./workspace/sqlite-index.js";
import { AppError } from "./errors/app-error.js";
import type { LLMProvider } from "./llm/llm.interface.js";
import { GeminiAdapter } from "./llm/adapters/gemini.adapter.js";
import { ContextBuilder } from "./agent/context-builder.js";
import { createMemoryTools } from "./tools/memory/memory.tools.js";
import { createWindowsTools } from "./tools/computer/windows.tool.js";
import { createReadFileTool } from "./tools/filesystem/read-file.tool.js";
import { KillSwitch } from "./security/kill-switch.js";
import { ConfirmationService } from "./security/confirmation.js";
import { PermissionService } from "./security/permissions.js";
import { BudgetService } from "./workspace/budget.js";
import { SkillLockService } from "./skills/skill-lock.js";
import { SkillLoader } from "./skills/skill-loader.js";
import { createLoadSkillTool } from "./tools/skills/load-skill.tool.js";
import { CompactionService } from "./agent/compaction.js";
import { SubAgentManager } from "./agent/subagent.js";
import { createSessionsSpawnTool } from "./tools/skills/sessions-spawn.tool.js";
import { StatsService } from "./workspace/stats.js";
function createProvider(): LLMProvider {
  if (env.LLM_PROVIDER === "gemini") {
    if (!env.LLM_API_KEY) {
      throw new AppError(
        "LLM_API_KEY is required in .env when LLM_PROVIDER=gemini",
        400,
        "VALIDATION_ERROR"
      );
    }
    return new GeminiAdapter({ apiKey: env.LLM_API_KEY, model: env.LLM_MODEL });
  }

  return new MockLLMProvider([
    {
      type: "tool_calls",
      calls: [{ id: "c1", name: "get_current_time", arguments: {} }],
      usage: { inputTokens: 50, outputTokens: 15 },
    },
    {
      type: "final",
      content: "Hello! 7A Gateway (mock mode) checked the system clock for you.",
      usage: { inputTokens: 80, outputTokens: 20 },
    },
  ]);
}
async function main(): Promise<void> {
  const command = process.argv[2];
  const paths = await bootstrapWorkspace();
  const authToken = (await fs.readFile(paths.tokenPath, "utf-8")).trim();
  if (command === "index" && process.argv[3] === "rebuild") {
  const queue = new LaneQueue();
  const memoryFile = new MemoryFileService(paths, queue);
  const sqliteIndex = new SqliteIndexService(paths.sqliteIndexPath);
  const facts = await memoryFile.listFacts();
  sqliteIndex.rebuildFromFacts(facts);
  sqliteIndex.close();
  console.log(`✅ Rebuilt index.sqlite with ${facts.length} facts from MEMORY.md.`);
  return;
}
  if (command === "daemon") {
    const queue = new LaneQueue();
const transcript = new TranscriptService(paths.sessionsDir);
const auditlog = new AuditLogService(paths.auditLogPath);
const memoryFile = new MemoryFileService(paths, queue);
const sqliteIndex = new SqliteIndexService(paths.sqliteIndexPath);
const skillLock = new SkillLockService(paths.skillsLockPath);
const skillLoader = new SkillLoader(paths.skillsDir, skillLock);
const contextBuilder = new ContextBuilder(memoryFile, sqliteIndex, skillLoader);
const killSwitch = new KillSwitch();
const confirmation = new ConfirmationService({ timeoutMs: 60_000 });
const permissions = new PermissionService(confirmation, "standard");
const budget = new BudgetService(paths.usageLogPath, env.MONTHLY_BUDGET_INR);
await budget.loadCurrentMonthSpend();

const registry = new ToolRegistry();
registry.register(get_current_time);
for (const t of createMemoryTools(memoryFile, sqliteIndex)) registry.register(t);
for (const t of createWindowsTools()) registry.register(t);
registry.register(createReadFileTool(paths.workspaceDir));
registry.register(createLoadSkillTool(skillLoader));

const llm = createProvider();
const compaction = new CompactionService({
  llm,
  memoryFile,
  sqliteIndex,
  transcript,
  auditlog,
});
const agent = new AgentLoop({
  llm,
  registry,
  queue,
  transcript,
  auditlog,
  contextBuilder,
  killSwitch,
  permissions,
  budget,
  compaction,
  modelName: env.LLM_MODEL,
  dryRun: env.DRY_RUN,
});

const subAgentManager = new SubAgentManager({
  runChild: (childSessionId, task, allowedTools, depth) =>
    agent.runTurn(childSessionId, task, allowedTools, depth),
  allToolNames: () => registry.list().map((t) => t.name),
  auditlog,
  killSwitch,
});
registry.register(createSessionsSpawnTool(subAgentManager));
    const gateway = new GatewayServer(
      { port: env.GATEWAY_PORT, authToken },
      { agent, killSwitch, confirmation }
    );

    const addr = await gateway.start();
    console.log(`🚀 7A Gateway Daemon listening on ws://${addr.host}:${addr.port}`);
    console.log(`📁 Workspace: ${paths.workspaceDir}`);
    console.log(`🧠 LLM Provider: ${llm.name} (model: ${JSON.stringify(env.LLM_MODEL)})`);

    process.on("SIGINT", async () => {
      console.log("\nShutting down 7A Gateway...");
      sqliteIndex.close();
      await gateway.stop();
      process.exit(0);
    });
    return;
  }

  if (command === "chat") {
    const cli = new CliChannel({
      wsUrl: `ws://127.0.0.1:${env.GATEWAY_PORT}`,
      authToken,
    });
    await cli.start();
    return;
  }

  if (command === "stats") {
    const dateArg = process.argv[3];
    const statsService = new StatsService(paths.auditLogPath, paths.usageLogPath);
    const stats = await statsService.compute(dateArg);
    console.log(statsService.formatReport(stats));
    return;
  }

  console.log(
    "Usage:\n  node dist/index.js daemon\n  node dist/index.js chat\n  node dist/index.js index rebuild\n  node dist/index.js stats [YYYY-MM-DD|all]"
  );
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
