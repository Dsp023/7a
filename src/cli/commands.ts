import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { WorkspacePaths } from "../bootstrap.js";
import {
  ConfigService,
  createDefaultConfig,
  parseModelRef,
  PROVIDER_IDS,
  ProviderId,
  SevenAConfig,
} from "../config/config.service.js";
import { CredentialsService, maskSecret } from "../config/credentials.js";
import { AppError } from "../errors/app-error.js";
import { createSingleProvider } from "../llm/provider.factory.js";
import { MemoryFileService } from "../workspace/memory-file.js";
import { SqliteIndexService } from "../workspace/sqlite-index.js";
import { LaneQueue } from "../queue/lane-queue.js";
import { AuditLogService } from "../workspace/audit-log.js";
import { TranscriptService } from "../workspace/transcript.js";
import { StatsService } from "../workspace/stats.js";
import { SkillLockService } from "../skills/skill-lock.js";
import { parseSkillMarkdown } from "../skills/skill-loader.js";
import { CronService } from "../daemon/cron.js";
import { renderBox, tui } from "./tui.js";

const DEFAULT_MODEL_BY_PROVIDER: Record<ProviderId, string> = {
  gemini: "gemini-2.5-flash",
  anthropic: "claude-3-7-sonnet-latest",
  openai: "gpt-4o",
  openrouter: "anthropic/claude-3.5-sonnet",
  groq: "llama-3.3-70b-versatile",
  ollama: "llama3.2",
  mock: "mock-v1",
};

export interface CliRuntimeContext {
  paths: WorkspacePaths;
  configService: ConfigService;
  credentials: CredentialsService;
  configPath: string;
  credentialsPath: string;
}

export function createCliContext(paths: WorkspacePaths): CliRuntimeContext {
  const configPath = path.join(paths.rootDir, "7a.json");
  const credentialsPath = path.join(paths.rootDir, "credentials.json");
  return {
    paths,
    configPath,
    credentialsPath,
    configService: new ConfigService(configPath),
    credentials: new CredentialsService(credentialsPath),
  };
}

/**
 * Seeds ~/.7a/7a.json and ~/.7a/credentials.json from legacy .env values on first run.
 */
export async function migrateLegacyEnvIfNeeded(
  ctx: CliRuntimeContext,
  legacyEnv: {
    LLM_PROVIDER: string;
    LLM_MODEL: string;
    LLM_API_KEY?: string | undefined;
    GATEWAY_PORT: number;
    MONTHLY_BUDGET_INR: number | null;
    DRY_RUN: boolean;
  }
): Promise<SevenAConfig> {
  if (await ctx.configService.exists()) {
    return ctx.configService.load();
  }

  const cfg = createDefaultConfig();
  const prov = (PROVIDER_IDS as readonly string[]).includes(legacyEnv.LLM_PROVIDER)
    ? (legacyEnv.LLM_PROVIDER as ProviderId)
    : "gemini";

  cfg.agent.model.primary = `${prov}/${legacyEnv.LLM_MODEL || DEFAULT_MODEL_BY_PROVIDER[prov]}`;
  cfg.providers[prov].enabled = true;
  cfg.gateway.port = legacyEnv.GATEWAY_PORT;
  cfg.budget.monthlyBudgetInr =
    legacyEnv.MONTHLY_BUDGET_INR !== null && legacyEnv.MONTHLY_BUDGET_INR > 0
      ? legacyEnv.MONTHLY_BUDGET_INR
      : null;
  cfg.security.dryRun = legacyEnv.DRY_RUN;

  if (legacyEnv.LLM_API_KEY && prov !== "mock" && prov !== "ollama") {
    await ctx.credentials.setApiKey(prov, legacyEnv.LLM_API_KEY);
  }

  return ctx.configService.save(cfg);
}

export async function runLaunchCommand(
  ctx: CliRuntimeContext,
  args: string[]
): Promise<string> {
  if (args.includes("--baseline")) {
    const cfg = await ctx.configService.load();
    await ctx.configService.save(cfg);
    return `✅ Baseline 7A config written to ${ctx.configPath}`;
  }

  const rl = readline.createInterface({ input, output });
  try {
    console.log("\n🚀 7A Launch Setup Wizard\n");
    const cfg = await ctx.configService.load();

    console.log("Available providers: gemini, anthropic (Claude), openai (GPT), openrouter, groq, ollama (local), mock");
    const currentRef = parseModelRef(cfg.agent.model.primary);
    const chosenProvRaw = (
      await rl.question(`Primary provider [${currentRef.provider}]: `)
    ).trim().toLowerCase();

    const provider: ProviderId =
      chosenProvRaw && (PROVIDER_IDS as readonly string[]).includes(chosenProvRaw)
        ? (chosenProvRaw as ProviderId)
        : currentRef.provider;

    const defaultModel =
      provider === currentRef.provider
        ? currentRef.model
        : DEFAULT_MODEL_BY_PROVIDER[provider];

    const modelId =
      (await rl.question(`Model ID [${defaultModel}]: `)).trim() || defaultModel;

    cfg.agent.model.primary = `${provider}/${modelId}`;
    cfg.providers[provider].enabled = true;

    if (provider === "ollama") {
      const currentUrl = cfg.providers.ollama.baseUrl ?? "http://localhost:11434/v1";
      const baseUrl = (await rl.question(`Ollama Base URL [${currentUrl}]: `)).trim();
      if (baseUrl) cfg.providers.ollama.baseUrl = baseUrl;
    } else if (provider !== "mock") {
      const existing = await ctx.credentials.getApiKey(provider);
      const hint = existing ? "leave blank to keep existing key" : "paste API key";
      const key = (await rl.question(`${provider.toUpperCase()} API Key (${hint}): `)).trim();
      if (key) {
        await ctx.credentials.setApiKey(provider, key);
      }
    }

    const fbRaw = (
      await rl.question(
        `Fallback model ref (optional, e.g. ollama/llama3.2) [${cfg.agent.model.fallbacks[0] ?? "none"}]: `
      )
    ).trim();
    if (fbRaw && fbRaw !== "none") {
      parseModelRef(fbRaw);
      cfg.agent.model.fallbacks = [fbRaw];
    } else if (fbRaw === "none") {
      cfg.agent.model.fallbacks = [];
    }

    const portRaw = (
      await rl.question(`Gateway port [${cfg.gateway.port}]: `)
    ).trim();
    if (portRaw) cfg.gateway.port = Number(portRaw);

    const userName = (
      await rl.question("Your name (stored locally in USER.md, optional): ")
    ).trim();
    if (userName) {
      const currentUserMd = await fs.readFile(ctx.paths.userPath, "utf-8").catch(() => "");
      if (!currentUserMd || currentUserMd.includes("User Profile")) {
        await fs.writeFile(
          ctx.paths.userPath,
          `# USER\nName: ${userName}\nPreferences: concise, practical answers\n`,
          { encoding: "utf-8", mode: 0o600 }
        );
      }
    }

    await ctx.configService.save(cfg);

    const testAnswer = (
      await rl.question("Run a live test completion now? (y/N): ")
    ).trim().toLowerCase();

    if (testAnswer === "y" || testAnswer === "yes") {
      try {
        const llm = await createSingleProvider(cfg.agent.model.primary, cfg, ctx.credentials);
        const res = await llm.generateResponse({
          messages: [{ sessionId: "launch", role: "user", content: "Reply with '7A ready' only." }],
        });
        console.log(`✅ Live test passed (${cfg.agent.model.primary}): ${res.content ?? "OK"}`);
      } catch (err: unknown) {
        console.warn(
          `⚠️ Live test failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    return `\n✅ Saved configuration to ${ctx.configPath} and secrets to ${ctx.credentialsPath}`;
  } finally {
    rl.close();
  }
}

export async function runConfigureCommand(
  ctx: CliRuntimeContext,
  args: string[]
): Promise<string> {
  const sectionIdx = args.indexOf("--section");
  let section = sectionIdx !== -1 ? args[sectionIdx + 1] : undefined;

  const rl = readline.createInterface({ input, output });
  try {
    const cfg = await ctx.configService.load();

    if (!section) {
      console.log("\nSections: model, gateway, budget, security");
      section = (await rl.question("Which section do you want to configure? ")).trim().toLowerCase();
    }

    if (section === "model") {
      const primary = (
        await rl.question(`Primary model <provider/model> [${cfg.agent.model.primary}]: `)
      ).trim();
      if (primary) {
        const parsed = parseModelRef(primary);
        cfg.agent.model.primary = primary;
        cfg.providers[parsed.provider].enabled = true;
      }
      const fb = (
        await rl.question(
          `Fallback models (comma-separated, or 'none') [${cfg.agent.model.fallbacks.join(",") || "none"}]: `
        )
      ).trim();
      if (fb === "none") cfg.agent.model.fallbacks = [];
      else if (fb) {
        const list = fb.split(",").map((s) => s.trim()).filter(Boolean);
        list.forEach(parseModelRef);
        cfg.agent.model.fallbacks = list;
      }
    } else if (section === "gateway") {
      const port = (await rl.question(`Gateway port [${cfg.gateway.port}]: `)).trim();
      if (port) cfg.gateway.port = Number(port);
    } else if (section === "budget") {
      const cap = (
        await rl.question(
          `Monthly INR budget cap (or 'null' to disable) [${cfg.budget.monthlyBudgetInr ?? "null"}]: `
        )
      ).trim();
      if (cap === "null") cfg.budget.monthlyBudgetInr = null;
      else if (cap) cfg.budget.monthlyBudgetInr = Number(cap);
    } else if (section === "security") {
      const mode = (
        await rl.question(`Permission mode (standard/trusted) [${cfg.security.permissionMode}]: `)
      ).trim();
      if (mode === "standard" || mode === "trusted") cfg.security.permissionMode = mode;
      const dry = (await rl.question(`Dry run (true/false) [${cfg.security.dryRun}]: `)).trim();
      if (dry === "true" || dry === "false") cfg.security.dryRun = dry === "true";
      const extraPaths = (
        await rl.question(
          `Allowed local paths (comma-separated, Enter to keep current): `
        )
      ).trim();
      if (extraPaths) {
        cfg.security.allowedPaths = extraPaths
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      }
    } else {
      throw new AppError(
        `Unknown section '${section}'. Choose: model, gateway, budget, security.`,
        400,
        "VALIDATION_ERROR"
      );
    }

    await ctx.configService.save(cfg);
    return `✅ Updated '${section}' in ${ctx.configPath}`;
  } finally {
    rl.close();
  }
}

export async function runModelsCommand(
  ctx: CliRuntimeContext,
  args: string[]
): Promise<string> {
  const sub = args[0] ?? "list";
  const cfg = await ctx.configService.load();

  if (sub === "set") {
    const modelRef = args[1];
    if (!modelRef) {
      throw new AppError("Usage: 7a models set <provider>/<model-id>", 400, "VALIDATION_ERROR");
    }
    const parsed = parseModelRef(modelRef);
    cfg.agent.model.primary = `${parsed.provider}/${parsed.model}`;
    cfg.providers[parsed.provider].enabled = true;
    await ctx.configService.save(cfg);

    const apiKey = await ctx.credentials.getApiKey(parsed.provider);
    const keyWarning =
      parsed.provider !== "mock" && parsed.provider !== "ollama" && !apiKey
        ? `\n⚠️  No API key found for '${parsed.provider}'. Run \`7a launch\` or set ${parsed.provider.toUpperCase()}_API_KEY.`
        : "";
    return `✅ Primary model set to ${cfg.agent.model.primary}${keyWarning}`;
  }

  if (sub === "fallbacks") {
    const rawList = args.slice(1);
    if (rawList.length === 0) {
      return `Fallbacks: ${cfg.agent.model.fallbacks.join(", ") || "(none)"}`;
    }
    if (rawList[0] === "clear") {
      cfg.agent.model.fallbacks = [];
    } else {
      rawList.forEach(parseModelRef);
      cfg.agent.model.fallbacks = rawList;
    }
    await ctx.configService.save(cfg);
    return `✅ Updated fallbacks: ${cfg.agent.model.fallbacks.join(", ") || "(none)"}`;
  }

  // Default: "list"
  const statuses = await ctx.credentials.listMaskedStatus();
  const lines = [
    `Primary model:   ${cfg.agent.model.primary}`,
    `Fallbacks:       ${cfg.agent.model.fallbacks.join(", ") || "(none)"}`,
    "",
    "Providers & Credentials:",
  ];

  for (const s of statuses) {
    const enabledTag = cfg.providers[s.provider]?.enabled ? "enabled " : "disabled";
    const preset = DEFAULT_MODEL_BY_PROVIDER[s.provider];
    lines.push(
      `  - ${s.provider.padEnd(11)} [${enabledTag}] key: ${s.masked.padEnd(16)} (${s.source})  e.g. ${s.provider}/${preset}`
    );
  }
  return lines.join("\n");
}

export async function runConfigCommand(
  ctx: CliRuntimeContext,
  args: string[]
): Promise<string> {
  const sub = args[0] ?? "get";

  if (sub === "set") {
    const key = args[1];
    const value = args[2];
    if (!key || value === undefined) {
      throw new AppError("Usage: 7a config set <dot.path> <value>", 400, "VALIDATION_ERROR");
    }
    await ctx.configService.setValue(key, value);
    return `✅ Set ${key} = ${value} in ${ctx.configPath}`;
  }

  const cfg = await ctx.configService.load();
  return JSON.stringify(cfg, null, 2);
}

export async function runDoctorCommand(
  ctx: CliRuntimeContext,
  fetchFn: typeof fetch = fetch
): Promise<{ healthy: boolean; report: string }> {
  const checks: string[] = [];
  let healthy = true;

  // 1. Config check
  let cfg: SevenAConfig;
  try {
    cfg = await ctx.configService.load();
    checks.push(`✅ Config (${ctx.configPath}): valid (primary = ${cfg.agent.model.primary})`);
  } catch (err: unknown) {
    healthy = false;
    checks.push(`❌ Config error: ${err instanceof Error ? err.message : String(err)}`);
    return {
      healthy,
      report: renderBox("7A System Doctor", checks, "Status: Issues detected", "red"),
    };
  }

  // 2. Gateway token check
  try {
    const token = (await fs.readFile(ctx.paths.tokenPath, "utf-8")).trim();
    checks.push(`✅ Gateway token: present (${token.length} chars)`);
  } catch {
    healthy = false;
    checks.push(`❌ Gateway token missing at ${ctx.paths.tokenPath}`);
  }

  // 3. Credentials for primary + fallback models
  const refs = [cfg.agent.model.primary, ...cfg.agent.model.fallbacks];
  for (const ref of refs) {
    const { provider } = parseModelRef(ref);
    if (provider === "mock") {
      checks.push(`✅ Model ${ref}: mock provider (no API key needed)`);
      continue;
    }
    if (provider === "ollama") {
      const base = (cfg.providers.ollama.baseUrl ?? "http://localhost:11434/v1").replace(/\/v1\/?$/, "");
      try {
        const res = await fetchFn(`${base}/api/tags`, { signal: AbortSignal.timeout(2_000) });
        if (res.ok) {
          checks.push(`✅ Model ${ref}: local Ollama reachable at ${base}`);
        } else {
          healthy = false;
          checks.push(`⚠️  Model ${ref}: Ollama returned HTTP ${res.status}`);
        }
      } catch {
        healthy = false;
        checks.push(`❌ Model ${ref}: Ollama not reachable at ${base}`);
      }
      continue;
    }

    const key = await ctx.credentials.getApiKey(provider);
    if (key) {
      checks.push(`✅ Model ${ref}: API key configured`);
    } else {
      healthy = false;
      checks.push(`❌ Model ${ref}: missing API key (run \`7a launch\`)`);
    }
  }

  // 4. Memory & SQLite FTS5 check
  try {
    const memoryFile = new MemoryFileService(ctx.paths, new LaneQueue());
    const facts = await memoryFile.listFacts();
    const sqlite = new SqliteIndexService(ctx.paths.sqliteIndexPath);
    sqlite.search("health_check", 1);
    sqlite.close();
    checks.push(`✅ Memory & SQLite FTS5: ${facts.length} facts in MEMORY.md`);
  } catch (err: unknown) {
    healthy = false;
    checks.push(`❌ Memory/SQLite error: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    healthy,
    report: renderBox(
      "7A System Doctor",
      checks,
      healthy ? "All checks passed cleanly" : "Action needed: see items marked ❌ / ⚠️",
      healthy ? "green" : "red"
    ),
  };
}

export async function runStatusCommand(
  ctx: CliRuntimeContext,
  args: string[],
  fetchFn: typeof fetch = fetch
): Promise<string> {
  const cfg = await ctx.configService.load();
  let gatewayOnline = false;

  try {
    const res = await fetchFn(`http://${cfg.gateway.host}:${cfg.gateway.port}/health`, {
      signal: AbortSignal.timeout(1_200),
    });
    gatewayOnline = res.ok;
  } catch {
    gatewayOnline = false;
  }

  const memoryFile = new MemoryFileService(ctx.paths, new LaneQueue());
  const facts = await memoryFile.listFacts();
  const stats = await new StatsService(ctx.paths.auditLogPath, ctx.paths.usageLogPath).compute();

  let sessionCount = 0;
  try {
    const files = await fs.readdir(ctx.paths.sessionsDir);
    sessionCount = files.filter((f) => f.endsWith(".jsonl")).length;
  } catch {
    sessionCount = 0;
  }

  const summary = {
    gateway: {
      status: gatewayOnline ? "online" : "offline",
      url: `ws://${cfg.gateway.host}:${cfg.gateway.port}`,
    },
    model: cfg.agent.model,
    workspace: ctx.paths.workspaceDir,
    memories: facts.length,
    sessions: sessionCount,
    today: stats,
  };

  if (args.includes("--json")) {
    return JSON.stringify(summary, null, 2);
  }

  return renderBox(
    "7A System Status",
    [
      {
        label: "Gateway",
        value: `${gatewayOnline ? tui.green("● online") : tui.amber("○ offline")}  ${tui.white(summary.gateway.url)}`,
      },
      { label: "Primary LLM", value: tui.white(cfg.agent.model.primary) },
      { label: "Fallbacks", value: tui.gray(cfg.agent.model.fallbacks.join(", ") || "(none)") },
      { label: "Workspace", value: tui.gray(ctx.paths.workspaceDir) },
      { label: "Memories", value: `${tui.green(String(facts.length))} facts in MEMORY.md` },
      { label: "Sessions", value: `${tui.white(String(sessionCount))} transcript files` },
      {
        label: "Budget Cap",
        value:
          cfg.budget.monthlyBudgetInr !== null
            ? tui.white(`₹${cfg.budget.monthlyBudgetInr.toFixed(2)}/mo`)
            : tui.gray("unlimited"),
      },
      {
        label: "Security",
        value: `${cfg.security.permissionMode === "trusted" ? tui.green("trusted") : tui.amber("standard")}${cfg.security.dryRun ? tui.red(" (dry-run)") : ""} · ${tui.white(String(cfg.security.allowedPaths.length))} dirs`,
      },
      {
        label: "Today",
        value: `${tui.white(String(stats.agentTurns))} turns · ${tui.white(String(stats.totalTokens))} tokens · ${tui.green(`₹${stats.estimatedCostInr.toFixed(2)}`)}`,
      },
    ],
    "Run `7a chat` to connect or `7a gateway start` if offline",
    gatewayOnline ? "zinc" : "amber"
  );
}

export async function runSessionsCommand(
  ctx: CliRuntimeContext,
  args: string[]
): Promise<string> {
  const sub = args[0] ?? "list";

  if (sub === "show") {
    const sessionId = args[1];
    if (!sessionId) {
      throw new AppError("Usage: 7a sessions show <sessionId>", 400, "VALIDATION_ERROR");
    }
    const transcript = new TranscriptService(ctx.paths.sessionsDir);
    const msgs = await transcript.read(sessionId);
    if (msgs.length === 0) return `No messages found for session '${sessionId}'.`;
    return msgs
      .slice(-20)
      .map((m, idx) => `[${idx + 1}] (${m.role}/${m.trust ?? "trusted"}): ${m.content.slice(0, 160)}`)
      .join("\n");
  }

  let files: string[] = [];
  try {
    files = (await fs.readdir(ctx.paths.sessionsDir)).filter((f) => f.endsWith(".jsonl"));
  } catch {
    files = [];
  }

  if (files.length === 0) return "No sessions recorded yet.";

  const transcript = new TranscriptService(ctx.paths.sessionsDir);
  const rows: string[] = ["Sessions", "---------------------------------"];
  for (const file of files) {
    const id = file.replace(/\.jsonl$/, "");
    const msgs = await transcript.read(id);
    const stat = await fs.stat(path.join(ctx.paths.sessionsDir, file));
    rows.push(`  - ${id.padEnd(20)} ${String(msgs.length).padStart(4)} msgs   updated ${stat.mtime.toISOString().slice(0, 19)}`);
  }
  return rows.join("\n");
}

export async function runMemoryCliCommand(
  ctx: CliRuntimeContext,
  args: string[]
): Promise<string> {
  const sub = args[0] ?? "status";
  const memoryFile = new MemoryFileService(ctx.paths, new LaneQueue());
  const sqlite = new SqliteIndexService(ctx.paths.sqliteIndexPath);

  try {
    if (sub === "index") {
      const facts = await memoryFile.listFacts();
      sqlite.rebuildFromFacts(facts);
      return `✅ Rebuilt index.sqlite with ${facts.length} facts from MEMORY.md.`;
    }

    if (sub === "search") {
      const query = args.slice(1).join(" ").trim();
      if (!query) throw new AppError("Usage: 7a memory search <query>", 400, "VALIDATION_ERROR");
      const hits = sqlite.search(query, 5);
      if (hits.length === 0) return `No memory hits for '${query}'.`;
      return hits
        .map((h, i) => `${i + 1}. [${h.ref}] (imp=${h.importance}, score=${h.score.toFixed(2)}) ${h.text}`)
        .join("\n");
    }

    const [facts, pending] = await Promise.all([memoryFile.listFacts(), memoryFile.listPending()]);
    return [
      "7A Memory Status",
      "---------------------------------",
      `MEMORY.md facts:         ${facts.length}`,
      `MEMORY.pending.md queue: ${pending.length}`,
      `SQLite index path:       ${ctx.paths.sqliteIndexPath}`,
    ].join("\n");
  } finally {
    sqlite.close();
  }
}

export async function runSkillsCliCommand(
  ctx: CliRuntimeContext,
  args: string[]
): Promise<string> {
  const sub = args[0] ?? "list";
  const lockService = new SkillLockService(ctx.paths.skillsLockPath);

  if (sub === "approve") {
    const name = args[1];
    if (!name) throw new AppError("Usage: 7a skills approve <skill-name>", 400, "VALIDATION_ERROR");
    const skillPath = path.join(ctx.paths.skillsDir, path.basename(name), "SKILL.md");
    const raw = await fs.readFile(skillPath, "utf-8");
    const hash = await lockService.approve(name, raw);
    return `✅ Approved skill '${name}' (sha256: ${hash.slice(0, 12)}...) in skills.lock`;
  }

  if (sub === "info") {
    const name = args[1];
    if (!name) throw new AppError("Usage: 7a skills info <skill-name>", 400, "VALIDATION_ERROR");
    const skillPath = path.join(ctx.paths.skillsDir, path.basename(name), "SKILL.md");
    const raw = await fs.readFile(skillPath, "utf-8");
    const parsed = parseSkillMarkdown(raw, name);
    const verified = await lockService.verify(name, raw);
    return [
      `Skill:        ${parsed.name}`,
      `Description:  ${parsed.description}`,
      `Lock Status:  ${verified ? "✅ verified" : "⚠️ unapproved/modified"}`,
      `AllowedTools: ${parsed.allowedTools?.join(", ") ?? "(inherit)"}`,
    ].join("\n");
  }

  let entries: import("node:fs").Dirent[] = [];
  try {
    entries = await fs.readdir(ctx.paths.skillsDir, { withFileTypes: true });
  } catch {
    entries = [];
  }

  const dirs = entries.filter((e) => e.isDirectory());
  if (dirs.length === 0) return `No skills installed in ${ctx.paths.skillsDir}`;

  const lines = ["Installed Skills", "---------------------------------"];
  for (const dir of dirs) {
    try {
      const raw = await fs.readFile(path.join(ctx.paths.skillsDir, dir.name, "SKILL.md"), "utf-8");
      const parsed = parseSkillMarkdown(raw, dir.name);
      const verified = await lockService.verify(dir.name, raw);
      const tag = verified ? "✅ verified  " : "⚠️ unapproved";
      lines.push(`  - ${dir.name.padEnd(18)} [${tag}] ${parsed.description}`);
    } catch {
      lines.push(`  - ${dir.name.padEnd(18)} [❌ missing SKILL.md]`);
    }
  }
  return lines.join("\n");
}

export async function runCronCliCommand(
  ctx: CliRuntimeContext,
  args: string[]
): Promise<string> {
  const sub = args[0] ?? "list";
  const schedulesPath = path.join(ctx.paths.workspaceDir, "schedules.json");
  const cron = new CronService(schedulesPath);

  if (sub === "add") {
    const [name, schedule, ...promptParts] = args.slice(1);
    const prompt = promptParts.join(" ").trim();
    if (!name || !schedule || !prompt) {
      throw new AppError(
        'Usage: 7a cron add <name> "<schedule>" "<prompt>" (e.g. "@every 30m" or "0 9 * * *")',
        400,
        "VALIDATION_ERROR"
      );
    }
    const job = await cron.add({ name, schedule, prompt });
    return `✅ Scheduled job '${job.name}' (${job.id}) [${job.schedule}]`;
  }

  if (sub === "remove" || sub === "rm") {
    const idOrName = args[1];
    if (!idOrName) throw new AppError("Usage: 7a cron remove <id|name>", 400, "VALIDATION_ERROR");
    const removed = await cron.remove(idOrName);
    return removed ? `✅ Removed cron job '${idOrName}'.` : `⚠️ Cron job '${idOrName}' not found.`;
  }

  const jobs = await cron.list();
  if (jobs.length === 0) return "No scheduled cron jobs configured.";
  return jobs
    .map(
      (j) =>
        `  - ${j.id} (${j.name}) [${j.schedule}] runs=${j.runCount} last=${j.lastStatus ?? "never"}`
    )
    .join("\n");
}

export async function runLogsCommand(
  ctx: CliRuntimeContext,
  args: string[]
): Promise<string> {
  const tailIdx = args.indexOf("--tail");
  const limit = tailIdx !== -1 && args[tailIdx + 1] ? Number(args[tailIdx + 1]) || 20 : 20;
  const audit = new AuditLogService(ctx.paths.auditLogPath);
  const entries = await audit.readRecent(limit);

  if (entries.length === 0) return "No audit logs recorded yet.";
  return entries
    .map((e) => `${e.ts ?? ""} [${e.event}]${e.tool ? ` tool=${e.tool}` : ""}${e.error ? ` err=${e.error}` : ""}`)
    .join("\n");
}

export async function runTelegramCliCommand(
  ctx: CliRuntimeContext,
  args: string[]
): Promise<string> {
  const sub = args[0] ?? "status";
  const cfg = await ctx.configService.load();

  if (sub === "setup") {
    const rl = readline.createInterface({ input, output });
    try {
      console.log("\n📱 7A Telegram Remote Setup (Operate from your phone)\n");
      console.log("1. Open @BotFather on Telegram -> /newbot -> copy the bot token.");
      const tokenRaw = (
        await rl.question("Telegram Bot Token (Enter to keep existing): ")
      ).trim();
      if (tokenRaw) {
        await ctx.credentials.setTelegramToken(tokenRaw);
      }

      console.log("\n2. Enter your numeric Telegram User ID (or press Enter to check on first ping via /start).");
      console.log("   (Tip: message @userinfobot on Telegram to see your numeric ID)");
      const idRaw = (
        await rl.question(
          `Allowed User ID [${cfg.channels.telegram.allowedUserIds.join(", ") || "none"}]: `
        )
      ).trim();
      if (idRaw) {
        const parsedId = Number(idRaw);
        if (!Number.isInteger(parsedId) || parsedId <= 0) {
          throw new AppError("Telegram User ID must be a positive integer.", 400, "VALIDATION_ERROR");
        }
        if (!cfg.channels.telegram.allowedUserIds.includes(parsedId)) {
          cfg.channels.telegram.allowedUserIds.push(parsedId);
        }
      }

      cfg.channels.telegram.enabled = true;
      await ctx.configService.save(cfg);

      return [
        "",
        `✅ Telegram channel enabled in ${ctx.configPath}`,
        `   Allowed user IDs: ${cfg.channels.telegram.allowedUserIds.join(", ") || "(none yet — run: 7a telegram allow <id>)"}`,
        "   Start gateway to connect: 7a gateway start",
      ].join("\n");
    } finally {
      rl.close();
    }
  }

  if (sub === "allow") {
    const idRaw = args[1];
    const parsedId = Number(idRaw);
    if (!idRaw || !Number.isInteger(parsedId) || parsedId <= 0) {
      throw new AppError("Usage: 7a telegram allow <numericUserId>", 400, "VALIDATION_ERROR");
    }
    if (!cfg.channels.telegram.allowedUserIds.includes(parsedId)) {
      cfg.channels.telegram.allowedUserIds.push(parsedId);
    }
    cfg.channels.telegram.enabled = true;
    await ctx.configService.save(cfg);
    return `✅ Authorized Telegram User ID ${parsedId}. Restart gateway if currently running.`;
  }

  if (sub === "revoke") {
    const idRaw = args[1];
    const parsedId = Number(idRaw);
    if (!idRaw || !Number.isInteger(parsedId) || parsedId <= 0) {
      throw new AppError("Usage: 7a telegram revoke <numericUserId>", 400, "VALIDATION_ERROR");
    }
    cfg.channels.telegram.allowedUserIds = cfg.channels.telegram.allowedUserIds.filter(
      (id) => id !== parsedId
    );
    await ctx.configService.save(cfg);
    return `✅ Revoked Telegram User ID ${parsedId}.`;
  }

  if (sub === "disable") {
    cfg.channels.telegram.enabled = false;
    await ctx.configService.save(cfg);
    return "✅ Telegram channel disabled.";
  }

  const token = await ctx.credentials.getTelegramToken();
  return renderBox(
    "7A Telegram Channel",
    [
      {
        label: "Status",
        value: cfg.channels.telegram.enabled ? tui.green("● ENABLED") : tui.amber("○ DISABLED"),
      },
      {
        label: "Bot Token",
        value: token ? tui.cyan(maskSecret(token)) : tui.red("not configured (run: 7a telegram setup)"),
      },
      {
        label: "Allowed IDs",
        value: cfg.channels.telegram.allowedUserIds.join(", ") || tui.amber("(none — unauthorized until allowed)"),
      },
    ],
    "Commands: 7a telegram setup · 7a telegram allow <id> · 7a telegram disable",
    cfg.channels.telegram.enabled ? "green" : "amber"
  );
}
