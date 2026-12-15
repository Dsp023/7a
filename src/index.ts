#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { env } from "./config/env.js";
import { bootstrapWorkspace } from "./bootstrap.js";
import { LaneQueue } from "./queue/lane-queue.js";
import { TranscriptService } from "./workspace/transcript.js";
import { AuditLogService } from "./workspace/audit-log.js";
import { ToolRegistry } from "./tools/tool-registry.js";
import { get_current_time } from "./tools/builtins/get-current-time.tool.js";
import { AgentLoop } from "./agent/agent-loop.js";
import { GatewayServer } from "./daemon/gateway.js";
import { CliChannel } from "./channels/cli.channel.js";
import { MemoryFileService } from "./workspace/memory-file.js";
import { SqliteIndexService } from "./workspace/sqlite-index.js";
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
import { parseModelRef } from "./config/config.service.js";
import { createConfiguredLLMProvider } from "./llm/provider.factory.js";
import { CronService } from "./daemon/cron.js";
import {
  createCliContext,
  migrateLegacyEnvIfNeeded,
  runConfigCommand,
  runConfigureCommand,
  runCronCliCommand,
  runDoctorCommand,
  runLaunchCommand,
  runLogsCommand,
  runMemoryCliCommand,
  runModelsCommand,
  runSessionsCommand,
  runSkillsCliCommand,
  runStatusCommand,
} from "./cli/commands.js";

function extractGlobalFlags(argv: string[]): { profile?: string; rest: string[] } {
  const rest: string[] = [];
  let profile: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if ((arg === "--profile" || arg === "-p") && argv[i + 1]) {
      profile = argv[i + 1]!.replace(/[^a-zA-Z0-9_-]/g, "");
      i += 1;
      continue;
    }
    rest.push(arg);
  }

  return profile ? { profile, rest } : { rest };
}

function printUsage(): void {
  console.log(
    [
      "7A — Local-First Personal AI Agent CLI",
      "",
      "Setup & Configuration:",
      "  7a launch [--baseline]                 Interactive setup wizard",
      "  7a configure [--section <name>]        Configure model, gateway, budget, or security",
      "  7a config get | set <path> <value>     Inspect or update ~/.7a/7a.json",
      "  7a models list | set <provider/model>  Manage Claude, GPT, Gemini, OpenRouter, Groq, Ollama",
      "  7a doctor                              Verify config, keys, Ollama, and SQLite health",
      "",
      "Gateway, Chat & Diagnostics:",
      "  7a gateway [start|status]              Start or check the 127.0.0.1 WebSocket gateway",
      "  7a chat [-q \"<query>\"] [-s <session>]  Interactive chat or one-shot query",
      "  7a status [--json]                     Overview of gateway, models, memory, and spend",
      "  7a sessions [list|show <id>]           Inspect conversation transcripts",
      "  7a memory [status|search <q>|index]    Query or rebuild MEMORY.md + index.sqlite",
      "  7a skills [list|info|approve <name>]   Inspect or SHA-256 pin workspace skills",
      "  7a cron [list|add|remove]              Manage scheduled autonomous agent prompts",
      "  7a logs [--tail <n>]                   Inspect recent redacted audit.jsonl entries",
      "  7a stats [YYYY-MM-DD|all]              Show turns, tools, tokens, and INR spend",
      "",
      "Global Flag: --profile <name> (-p <name>) isolates state to ~/.7a-<name>",
    ].join("\n")
  );
}

async function main(): Promise<void> {
  const { profile, rest } = extractGlobalFlags(process.argv.slice(2));
  const command = rest[0];
  const args = rest.slice(1);

  const customRoot = profile ? path.join(os.homedir(), `.7a-${profile}`) : undefined;
  const paths = await bootstrapWorkspace(customRoot);
  const cliCtx = createCliContext(paths);
  const config = await migrateLegacyEnvIfNeeded(cliCtx, env);
  const authToken = (await fs.readFile(paths.tokenPath, "utf-8")).trim();

  if (command === "launch" || command === "setup") {
    console.log(await runLaunchCommand(cliCtx, args));
    return;
  }

  if (command === "configure") {
    console.log(await runConfigureCommand(cliCtx, args));
    return;
  }

  if (command === "config") {
    console.log(await runConfigCommand(cliCtx, args));
    return;
  }

  if (command === "models") {
    console.log(await runModelsCommand(cliCtx, args));
    return;
  }

  if (command === "doctor" || command === "health") {
    const res = await runDoctorCommand(cliCtx);
    console.log(res.report);
    if (!res.healthy) process.exitCode = 1;
    return;
  }

  if (command === "status") {
    console.log(await runStatusCommand(cliCtx, args));
    return;
  }

  if (command === "sessions") {
    console.log(await runSessionsCommand(cliCtx, args));
    return;
  }

  if (command === "memory") {
    console.log(await runMemoryCliCommand(cliCtx, args));
    return;
  }

  if (command === "skills") {
    console.log(await runSkillsCliCommand(cliCtx, args));
    return;
  }

  if (command === "cron") {
    console.log(await runCronCliCommand(cliCtx, args));
    return;
  }

  if (command === "logs") {
    console.log(await runLogsCommand(cliCtx, args));
    return;
  }

  if (command === "index" && args[0] === "rebuild") {
    console.log(await runMemoryCliCommand(cliCtx, ["index"]));
    return;
  }

  if (command === "stats") {
    const statsService = new StatsService(paths.auditLogPath, paths.usageLogPath);
    const stats = await statsService.compute(args[0]);
    console.log(statsService.formatReport(stats));
    return;
  }

  if (command === "gateway" && args[0] === "status") {
    console.log(await runStatusCommand(cliCtx, args.slice(1)));
    return;
  }

  if (command === "daemon" || (command === "gateway" && (args[0] === undefined || args[0] === "start"))) {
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
    const permissions = new PermissionService(confirmation, config.security.permissionMode);
    const budget = new BudgetService(paths.usageLogPath, config.budget.monthlyBudgetInr);
    await budget.loadCurrentMonthSpend();

    const registry = new ToolRegistry();
    registry.register(get_current_time);
    for (const t of createMemoryTools(memoryFile, sqliteIndex)) registry.register(t);
    for (const t of createWindowsTools()) registry.register(t);
    registry.register(createReadFileTool(paths.workspaceDir));
    registry.register(createLoadSkillTool(skillLoader));

    const llm = await createConfiguredLLMProvider(config, cliCtx.credentials);
    const primaryParsed = parseModelRef(config.agent.model.primary);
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
      modelName: primaryParsed.model,
      dryRun: config.security.dryRun,
    });

    const subAgentManager = new SubAgentManager({
      runChild: (childSessionId, task, allowedTools, depth) =>
        agent.runTurn(childSessionId, task, allowedTools, depth),
      allToolNames: () => registry.list().map((t) => t.name),
      auditlog,
      killSwitch,
    });
    registry.register(createSessionsSpawnTool(subAgentManager));

    const cron = new CronService(path.join(paths.workspaceDir, "schedules.json"), async (job) => {
      await agent.runTurn(`cron:${job.id}`, job.prompt);
    });
    cron.start(30_000);

    const gateway = new GatewayServer(
      { host: config.gateway.host, port: config.gateway.port, authToken },
      { agent, killSwitch, confirmation }
    );

    const addr = await gateway.start();
    console.log(`🚀 7A Gateway listening on ws://${addr.host}:${addr.port}`);
    console.log(`📁 Workspace: ${paths.workspaceDir}`);
    console.log(`⚙️  Config: ${cliCtx.configPath}`);
    console.log(`🧠 Primary Model: ${config.agent.model.primary}`);
    if (config.agent.model.fallbacks.length > 0) {
      console.log(`🛟 Fallbacks: ${config.agent.model.fallbacks.join(" -> ")}`);
    }

    process.on("SIGINT", async () => {
      console.log("\nShutting down 7A Gateway...");
      cron.stop();
      confirmation.cancelAll();
      sqliteIndex.close();
      await gateway.stop();
      process.exit(0);
    });
    return;
  }

  if (command === "chat") {
    const qIdx = args.indexOf("-q");
    const sIdx = args.indexOf("-s");
    const sessionId = sIdx !== -1 && args[sIdx + 1] ? args[sIdx + 1] : "s_default";

    const cli = new CliChannel({
      wsUrl: `ws://${config.gateway.host}:${config.gateway.port}`,
      authToken,
      ...(sessionId ? { sessionId } : {}),
    });

    if (qIdx !== -1 && args[qIdx + 1]) {
      const answer = await cli.runOneShot(args[qIdx + 1]!);
      console.log(answer);
      return;
    }

    await cli.start();
    return;
  }

  printUsage();
}

main().catch((err) => {
  console.error("Fatal error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
