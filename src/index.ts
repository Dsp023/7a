#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "./config/env.js";
import { bootstrapWorkspace } from "./bootstrap.js";
import { LaneQueue } from "./queue/lane-queue.js";
import { TranscriptService } from "./workspace/transcript.js";
import { AuditLogService } from "./workspace/audit-log.js";
import { ToolRegistry } from "./tools/tool-registry.js";
import { get_current_time } from "./tools/builtins/get-current-time.tool.js";
import { get_system_info } from "./tools/builtins/get-system-info.tool.js";
import { createCronTool } from "./tools/builtins/cron.tool.js";
import { AgentLoop } from "./agent/agent-loop.js";
import { GatewayServer, isLoopbackHost } from "./daemon/gateway.js";
import {
  formatClock,
  formatGatewayLogLine,
  renderBox,
  renderTopTelemetryBar,
  tui,
} from "./cli/tui.js";
import { CliChannel } from "./channels/cli.channel.js";
import { TelegramChannel } from "./channels/telegram.channel.js";
import { MemoryFileService } from "./workspace/memory-file.js";
import { SqliteIndexService } from "./workspace/sqlite-index.js";
import { ContextBuilder } from "./agent/context-builder.js";
import { createMemoryTools } from "./tools/memory/memory.tools.js";
import { createWindowsTools } from "./tools/computer/windows.tool.js";
import { createFilesystemTools } from "./tools/filesystem/filesystem.tools.js";
import { createWebTools } from "./tools/web/web.tools.js";
import { createShellTool } from "./tools/computer/shell.tool.js";
import { createProcessTools, BackgroundProcessManager } from "./tools/computer/process-manager.tool.js";
import { createCodeAstTool } from "./tools/code/code-ast.tool.js";
import { createPlanManager } from "./tools/builtins/plan.tool.js";
import { normalizeAllowedRoots } from "./tools/filesystem/path-guard.js";
import { seedStarterSkillsIfEmpty } from "./skills/starter-skills.js";
import { KillSwitch } from "./security/kill-switch.js";
import { ConfirmationService } from "./security/confirmation.js";
import { PermissionService } from "./security/permissions.js";
import { QuotaService } from "./workspace/budget.js";
import { createRedactedLogger } from "./observability/logger.js";
import { createRequire } from "node:module";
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
  runTelegramCliCommand,
  suggestCommand,
} from "./cli/commands.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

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

function printUsage(unknownCommand?: string): void {
  const cmdRow = (cmd: string, desc: string) =>
    `${tui.white(cmd.padEnd(40))} ${tui.gray(desc)}`;

  console.log();
  console.log(
    `${tui.white(tui.bold("◆ 7A"))} ${tui.gray(`v${pkg.version} — Local-First Personal AI Agent CLI`)}`
  );
  console.log(tui.hairline("─".repeat(78)));

  if (unknownCommand && !["help", "--help", "-h"].includes(unknownCommand)) {
    const suggestion = suggestCommand(unknownCommand);
    const hint = suggestion
      ? ` Did you mean ${tui.green(`7a ${suggestion}`)}?`
      : "";
    console.log(`${tui.red(`✗ Unknown command '${unknownCommand}'.`)}${hint}`);
    console.log();
  }

  console.log(
    renderBox("Setup & Configuration", [
      cmdRow("7a launch [--baseline]", "Easy interactive setup wizard"),
      cmdRow("7a configure [--section <name>]", "Configure model, gateway, quota, security, telegram"),
      cmdRow("7a config get | set <path> <value>", "Inspect or update ~/.7a/7a.json"),
      cmdRow("7a models list | set <provider/model>", "Manage Claude, GPT, Gemini, OpenRouter, Groq, Ollama"),
      cmdRow("7a doctor", "Verify config, API keys, Ollama & SQLite health"),
    ])
  );
  console.log();
  console.log(
    renderBox(
      "Gateway, Chat & Diagnostics",
      [
        cmdRow("7a gateway [start|status]", "Start or check the 127.0.0.1 WebSocket daemon"),
        cmdRow('7a chat [-q "<query>"] [-s <session>]', "Interactive TUI chat or one-shot query"),
        cmdRow("7a tui [-s <session>]", "Full interactive TUI console (alias of chat)"),
        cmdRow("7a ui", "Start loopback-only Gateway + local Web UI console"),
        cmdRow("7a status [--json]", "Overview of gateway, models, memory, and quota"),
        cmdRow("7a sessions [list|show <id>]", "Inspect conversation transcripts"),
        cmdRow("7a memory [status|search <q>|index]", "Query or rebuild MEMORY.md + index.sqlite"),
        cmdRow("7a skills [list|info|approve <name>]", "Inspect or SHA-256 pin workspace skills"),
        cmdRow("7a cron [list|add|remove]", "Manage scheduled autonomous agent prompts"),
        cmdRow("7a telegram [setup|allow <id>|status]", "Control 7A from your phone via Telegram"),
        cmdRow("7a logs [--tail <n>]", "Inspect recent redacted audit.jsonl entries"),
        cmdRow("7a stats [YYYY-MM-DD|all]", "Show turns, tools, tokens, and requests"),
      ],
      "Global Flag: --profile <name> (-p <name>) isolates state to ~/.7a-<name>"
    )
  );
  console.log();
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

  if (command === "telegram") {
    console.log(await runTelegramCliCommand(cliCtx, args));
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

  const isUiMode = command === "ui";
  if (
    isUiMode ||
    command === "daemon" ||
    (command === "gateway" && (args[0] === undefined || args[0] === "start"))
  ) {
    if (isUiMode && !isLoopbackHost(config.gateway.host)) {
      console.error(
        `Refusing to serve 7A Web UI on non-loopback host '${config.gateway.host}'. Bind gateway.host to 127.0.0.1, localhost, or ::1.`
      );
      process.exitCode = 1;
      return;
    }
    const logger = createRedactedLogger();
    const queue = new LaneQueue();
    const transcript = new TranscriptService(paths.sessionsDir, logger);
    const auditlog = new AuditLogService(paths.auditLogPath);
    const memoryFile = new MemoryFileService(paths, queue);
    const sqliteIndex = new SqliteIndexService(paths.sqliteIndexPath);
    const skillLock = new SkillLockService(paths.skillsLockPath);
    await seedStarterSkillsIfEmpty(paths.skillsDir, skillLock);
    const skillLoader = new SkillLoader(paths.skillsDir, skillLock);
    const allowedRoots = normalizeAllowedRoots([
      paths.workspaceDir,
      ...config.security.allowedPaths,
    ]);
    const existingAllowedRoots: string[] = [];
    for (const dir of allowedRoots) {
      try {
        const st = await fs.stat(dir);
        if (st.isDirectory()) existingAllowedRoots.push(dir);
      } catch {
        // Skip optional default folders not present on this host
      }
    }

    const contextBuilder = new ContextBuilder(
      memoryFile,
      sqliteIndex,
      skillLoader,
      existingAllowedRoots
    );
    const killSwitch = new KillSwitch();
    const confirmation = new ConfirmationService({ timeoutMs: 60_000 });
    const permissions = new PermissionService(confirmation, config.security.permissionMode);
    const quota = new QuotaService(paths.usageLogPath, config.quota);
    await quota.loadToday();

    let agentRef: AgentLoop | null = null;
    const cron = new CronService(
      path.join(paths.workspaceDir, "schedules.json"),
      async (job) => {
        if (agentRef) {
          await agentRef.runTurn(job.id, job.prompt);
        }
      },
      { queue, killSwitch, auditlog, logger }
    );

    const registry = new ToolRegistry();
    registry.register(get_current_time);
    registry.register(get_system_info);
    const planManager = createPlanManager({
      storagePath: path.join(paths.workspaceDir, "plans.json"),
    });
    registry.register(planManager.tool);
    registry.register(createCronTool(cron));
    for (const t of createMemoryTools(memoryFile, sqliteIndex)) registry.register(t);
    for (const t of createWindowsTools()) registry.register(t);
    for (const t of createWebTools()) registry.register(t);
    for (const t of createFilesystemTools(allowedRoots)) registry.register(t);
    registry.register(createCodeAstTool(allowedRoots));
    registry.register(
      createShellTool(allowedRoots, undefined, {
        envAllowlist: config.security.shellEnvAllowlist,
      })
    );
    const processTools = createProcessTools(
      allowedRoots,
      new BackgroundProcessManager({ envAllowlist: config.security.shellEnvAllowlist })
    );
    for (const t of processTools.tools) registry.register(t);
    registry.register(createLoadSkillTool(skillLoader));

    const llm = await createConfiguredLLMProvider(config, cliCtx.credentials);
    const primaryParsed = parseModelRef(config.agent.model.primary);
    const compaction = new CompactionService({
      llm,
      memoryFile,
      sqliteIndex,
      transcript,
      auditlog,
      quota,
      killSwitch,
      logger,
      modelName: primaryParsed.model,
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
      quota,
      compaction,
      logger,
      modelName: primaryParsed.model,
      maxIterations: config.agent.maxIterations,
      dryRun: config.security.dryRun,
    });
    agentRef = agent;

    const subAgentManager = new SubAgentManager({
      runChild: (childSessionId, task, allowedTools, depth, options) =>
        agent.runTurn(childSessionId, task, allowedTools, depth, options),
      allToolNames: () => registry.list().map((t) => t.name),
      auditlog,
      killSwitch,
    });
    registry.register(createSessionsSpawnTool(subAgentManager));

    cron.start(30_000);

    const readTextOrEmpty = async (filePath: string): Promise<string> => {
      try {
        return await fs.readFile(filePath, "utf-8");
      } catch {
        return "";
      }
    };

    const listStoredSessions = async () => {
      try {
        const entries = await fs.readdir(paths.sessionsDir);
        const results: Array<{
          sessionId: string;
          messageCount: number;
          updatedAt: string;
        }> = [];
        for (const name of entries) {
          if (!name.endsWith(".jsonl")) continue;
          const fullPath = path.join(paths.sessionsDir, name);
          const [st, raw] = await Promise.all([
            fs.stat(fullPath),
            fs.readFile(fullPath, "utf-8"),
          ]);
          const messageCount = raw
            .split(/\r?\n/)
            .filter((line) => line.trim().length > 0).length;
          results.push({
            sessionId: name.slice(0, -".jsonl".length),
            messageCount,
            updatedAt: st.mtime.toISOString(),
          });
        }
        return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      } catch {
        return [];
      }
    };

    const staticUiDir = isUiMode
      ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "ui")
      : undefined;

    const gateway = new GatewayServer(
      {
        host: isUiMode ? "127.0.0.1" : config.gateway.host,
        port: config.gateway.port,
        authToken,
        ...(staticUiDir !== undefined ? { staticUiDir } : {}),
      },
      {
        agent,
        killSwitch,
        confirmation,
        registry,
        transcript,
        memoryStore: memoryFile,
        queue,
        modelName: config.agent.model.primary,
        permissionMode: config.security.permissionMode,
        onSessionGrant: (sid, toolName) => {
          permissions.grantSessionTool(sid, toolName);
        },
        sessionsLister: listStoredSessions,
        skillsProvider: async () => {
          const [index, lock] = await Promise.all([
            skillLoader.listIndex(),
            skillLock.readLock(),
          ]);
          return index.map((sk) => ({
            name: sk.name,
            description: sk.description,
            approved: Boolean(lock[sk.name]),
          }));
        },
        memoryReader: async () => {
          const [memoryMd, soulMd, userMd, pending] = await Promise.all([
            readTextOrEmpty(paths.memoryPath),
            readTextOrEmpty(paths.soulPath),
            readTextOrEmpty(paths.userPath),
            memoryFile.listPending(),
          ]);
          return {
            memoryMd,
            soulMd,
            userMd,
            pending: pending.map((f) => ({
              id: f.id,
              text: f.text,
              category: f.category,
              source: f.source,
              importance: f.importance,
              date: f.date,
            })),
          };
        },
        planProvider: (sid) => planManager.getPlan(sid),
        cronProvider: () => cron.list(),
        quotaProvider: () => ({
          snapshot: quota.getSnapshot(),
          limits: quota.getLimits(),
        }),
        compactor: async (sid) => {
          const before = await transcript.read(sid);
          const after = await compaction.maybeFlush(sid, before, { force: true });
          const compacted = after.length < before.length;
          return {
            compacted,
            messageCount: after.length,
            ...(compacted ? { summary: `reduced ${before.length} -> ${after.length} msgs` } : {}),
          };
        },
        getHealth: () => ({
          db: "ok",
          cron: cron.getStatus(),
          telegram: {
            enabled: config.channels.telegram.enabled,
            connected: telegramChannel?.isConnected ?? false,
          },
          circuits:
            "getCircuitStates" in llm && typeof llm.getCircuitStates === "function"
              ? llm.getCircuitStates()
              : [],
        }),
        onLog: (entry) => {
          const line = formatGatewayLogLine(entry);
          if (line) console.log(line);
        },
      }
    );

    const addr = await gateway.start();

    let telegramChannel: TelegramChannel | null = null;
    let telegramStatusRow = tui.gray("disabled (run: 7a telegram setup)");
    if (config.channels.telegram.enabled) {
      const tgToken = await cliCtx.credentials.getTelegramToken();
      if (!tgToken) {
        telegramStatusRow = tui.red("enabled, missing bot token (run: 7a telegram setup)");
      } else {
        try {
          telegramChannel = new TelegramChannel({
            botToken: tgToken,
            wsUrl: `ws://${addr.host}:${addr.port}`,
            authToken,
            allowedUserIds: config.channels.telegram.allowedUserIds,
            pollTimeoutSec: config.channels.telegram.pollTimeoutSec,
            auditlog,
            onLog: (msg) => {
              console.log(`${tui.gray(`[${formatClock()}]`)} ${tui.cyan("📱")} ${msg}`);
            },
          });
          await telegramChannel.start();
          telegramStatusRow = `${tui.green(`● @${telegramChannel.username}`)} ${tui.gray(`(${config.channels.telegram.allowedUserIds.length} allowed)`)}`;
        } catch (err: unknown) {
          telegramChannel = null;
          const rawMsg = err instanceof Error ? err.message : String(err);
          const safeMsg = tgToken ? rawMsg.split(tgToken).join("[REDACTED]") : rawMsg;
          telegramStatusRow = tui.red(`failed: ${safeMsg}`);
        }
      }
    }

    const [skillsList, cronJobs] = await Promise.all([
      skillLoader.listIndex(),
      cron.list(),
    ]);

    const dashboardRows = [
      { label: "Gateway", value: `${tui.green("● online")}  ${tui.white(`ws://${addr.host}:${addr.port}`)}` },
      ...(isUiMode
        ? [
            { label: "Web UI", value: tui.cyan(`http://127.0.0.1:${addr.port}/`) },
            { label: "Token File", value: tui.gray(paths.tokenPath) },
          ]
        : []),
      { label: "Model", value: tui.white(config.agent.model.primary) },
      ...(config.agent.model.fallbacks.length > 0
        ? [{ label: "Fallbacks", value: tui.gray(config.agent.model.fallbacks.join(" -> ")) }]
        : []),
      {
        label: "Telegram",
        value: telegramStatusRow,
      },
      {
        label: "Security",
        value: `${config.security.permissionMode === "trusted" ? tui.green("trusted") : tui.amber("standard")}${config.security.dryRun ? tui.red(" (dry-run)") : ""}`,
      },
      {
        label: "Quota",
        value: `${tui.white(config.quota.dailyMaxTokens !== null ? `${config.quota.dailyMaxTokens} tok/day` : "unlimited tok/day")} · ${tui.white(config.quota.dailyMaxRequests !== null ? `${config.quota.dailyMaxRequests} req/day` : "unlimited req/day")}`,
      },
      {
        label: "Capabilities",
        value: `${tui.green(String(registry.list().length))} tools · ${tui.white(String(skillsList.length))} skills · ${tui.white(String(cronJobs.length))} cron · ${tui.white(String(existingAllowedRoots.length))} dirs`,
      },
      { label: "Workspace", value: tui.gray(paths.workspaceDir) },
    ];

    const cols = Math.max(60, process.stdout.columns ?? 100);
    console.log();
    console.log(
      renderTopTelemetryBar({
        hostLabel: `${addr.host}:${addr.port}`,
        online: true,
        model: config.agent.model.primary,
        sessionLabel: "uptime",
        elapsedMs: 0,
        cols,
      })
    );
    console.log(tui.hairline("─".repeat(cols)));
    console.log(
      renderBox(
        isUiMode ? "7A Web UI — loopback gateway" : "7A Daemon — local gateway",
        dashboardRows,
        isUiMode
          ? "^C Shutdown   7a tui   7a status   7a logs"
          : "^C Shutdown   7a chat   7a tui   7a status   7a logs",
        "zinc"
      )
    );
    console.log();

    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) {
        process.exit(0);
      }
      shuttingDown = true;
      console.log("\nShutting down 7A Gateway...");
      const forceTimer = setTimeout(() => process.exit(0), 3_000);
      forceTimer.unref();

      killSwitch.trigger();
      cron.stop();
      await telegramChannel?.stop();
      await processTools.manager.stopAll();
      confirmation.cancelAll();
      await gateway.stop();
      await queue.drain(2_000);
      sqliteIndex.close();
      process.exit(0);
    };

    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    return;
  }

  if (command === "chat" || command === "tui") {
    const qIdx = args.indexOf("-q");
    const sIdx = args.indexOf("-s");
    const sessionId = sIdx !== -1 && args[sIdx + 1] ? args[sIdx + 1] : "s_default";

    const cli = new CliChannel({
      wsUrl: `ws://${config.gateway.host}:${config.gateway.port}`,
      authToken,
      model: config.agent.model.primary,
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

  printUsage(command);
  if (command && !["help", "--help", "-h"].includes(command)) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Fatal error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
