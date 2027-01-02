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

const MODEL_PRESETS_BY_PROVIDER: Record<ProviderId, string[]> = {
  gemini: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.5-flash-lite"],
  anthropic: ["claude-3-7-sonnet-latest", "claude-3-5-haiku-latest"],
  openai: ["gpt-4o", "gpt-4o-mini"],
  openrouter: ["anthropic/claude-3.7-sonnet", "openai/gpt-4o-mini", "google/gemini-2.5-flash"],
  groq: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"],
  ollama: ["llama3.2", "qwen2.5-coder", "mistral"],
  mock: ["mock-v1"],
};

const PROVIDER_LABELS: Record<ProviderId, string> = {
  gemini: "Google Gemini",
  anthropic: "Anthropic Claude",
  openai: "OpenAI GPT",
  openrouter: "OpenRouter (Multi-Model)",
  groq: "Groq (Ultra-Fast)",
  ollama: "Ollama (Local / Free)",
  mock: "Mock (Offline Test)",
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
    const cfg = await ctx.configService.load();
    const currentRef = parseModelRef(cfg.agent.model.primary);

    console.log();
    console.log(
      renderBox(
        "7A Launch — Interactive Setup",
        [
          { label: "Config", value: tui.gray(ctx.configPath) },
          { label: "Credentials", value: tui.gray(`${ctx.credentialsPath} (0600)`) },
          { label: "Workspace", value: tui.gray(ctx.paths.workspaceDir) },
        ],
        "Press Enter at any step to accept the [default] shown in brackets."
      )
    );
    console.log();

    const providerListLines = PROVIDER_IDS.map((pid, idx) => {
      const marker = pid === currentRef.provider ? tui.green("●") : tui.gray("·");
      return `  ${marker} ${tui.white(`[${idx + 1}]`)} ${tui.white(pid.padEnd(11))} ${tui.gray(PROVIDER_LABELS[pid])}`;
    });
    console.log(renderBox("Step 1 · Choose LLM Provider", providerListLines));

    const defaultIdx = PROVIDER_IDS.indexOf(currentRef.provider) + 1;
    const chosenProvRaw = (
      await rl.question(`Provider [1-${PROVIDER_IDS.length} or name, default ${defaultIdx}=${currentRef.provider}]: `)
    )
      .trim()
      .toLowerCase();

    let provider: ProviderId = currentRef.provider;
    if (chosenProvRaw) {
      const num = Number(chosenProvRaw);
      if (Number.isInteger(num) && num >= 1 && num <= PROVIDER_IDS.length) {
        provider = PROVIDER_IDS[num - 1]!;
      } else if ((PROVIDER_IDS as readonly string[]).includes(chosenProvRaw)) {
        provider = chosenProvRaw as ProviderId;
      }
    }

    const presets = MODEL_PRESETS_BY_PROVIDER[provider];
    const defaultModel =
      provider === currentRef.provider && presets.includes(currentRef.model)
        ? currentRef.model
        : presets[0] ?? DEFAULT_MODEL_BY_PROVIDER[provider];

    console.log();
    console.log(
      renderBox(
        `Step 2 · Choose ${provider} Model`,
        presets.map(
          (m, idx) =>
            `  ${m === defaultModel ? tui.green("●") : tui.gray("·")} ${tui.white(`[${idx + 1}]`)} ${tui.white(m)}`
        ),
        "Enter a number [1..N], paste any model ID, or press Enter for default"
      )
    );

    const modelRaw = (await rl.question(`Model [${defaultModel}]: `)).trim();
    let modelId = defaultModel;
    if (modelRaw) {
      const num = Number(modelRaw);
      if (Number.isInteger(num) && num >= 1 && num <= presets.length) {
        modelId = presets[num - 1]!;
      } else {
        modelId = modelRaw;
      }
    }

    cfg.agent.model.primary = `${provider}/${modelId}`;
    cfg.providers[provider].enabled = true;

    if (provider === "ollama") {
      const currentUrl = cfg.providers.ollama.baseUrl ?? "http://localhost:11434/v1";
      const baseUrl = (await rl.question(`Ollama Base URL [${currentUrl}]: `)).trim();
      if (baseUrl) cfg.providers.ollama.baseUrl = baseUrl;
    } else if (provider !== "mock") {
      const existing = await ctx.credentials.getApiKey(provider);
      const hint = existing ? `keep existing ${maskSecret(existing)}` : "paste secret key";
      const key = (await rl.question(`${provider.toUpperCase()} API Key (${hint}): `)).trim();
      if (key) {
        await ctx.credentials.setApiKey(provider, key);
      }
    }

    const fbRaw = (
      await rl.question(
        `Fallback model (optional, e.g. ollama/llama3.2) [${cfg.agent.model.fallbacks[0] ?? "none"}]: `
      )
    ).trim();
    if (fbRaw === "none") {
      cfg.agent.model.fallbacks = [];
    } else if (fbRaw) {
      parseModelRef(fbRaw);
      cfg.agent.model.fallbacks = [fbRaw];
    }

    const modeRaw = (
      await rl.question(
        `Permission mode ([1] trusted — smooth, [2] standard — strict) [${cfg.security.permissionMode}]: `
      )
    )
      .trim()
      .toLowerCase();
    if (modeRaw === "1" || modeRaw === "trusted") cfg.security.permissionMode = "trusted";
    else if (modeRaw === "2" || modeRaw === "standard") cfg.security.permissionMode = "standard";

    const portRaw = (await rl.question(`Gateway port [${cfg.gateway.port}]: `)).trim();
    if (portRaw) cfg.gateway.port = Number(portRaw);

    const userName = (
      await rl.question("Your name (saved privately to USER.md, optional): ")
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

    const tgAnswer = (
      await rl.question(
        `Configure Telegram phone remote control? (y/N) [${cfg.channels.telegram.enabled ? "enabled" : "off"}]: `
      )
    )
      .trim()
      .toLowerCase();
    if (tgAnswer === "y" || tgAnswer === "yes") {
      const tgToken = (
        await rl.question("Telegram @BotFather Token (leave blank to keep existing): ")
      ).trim();
      if (tgToken) await ctx.credentials.setTelegramToken(tgToken);
      const tgIdRaw = (
        await rl.question("Your numeric Telegram User ID (from @userinfobot, optional): ")
      ).trim();
      if (tgIdRaw) {
        const parsedId = Number(tgIdRaw);
        if (Number.isInteger(parsedId) && parsedId > 0 && !cfg.channels.telegram.allowedUserIds.includes(parsedId)) {
          cfg.channels.telegram.allowedUserIds.push(parsedId);
        }
      }
      cfg.channels.telegram.enabled = true;
    }

    await ctx.configService.save(cfg);

    const testAnswer = (
      await rl.question("Run a live test completion now? (Y/n): ")
    )
      .trim()
      .toLowerCase();

    if (testAnswer === "" || testAnswer === "y" || testAnswer === "yes") {
      try {
        const llm = await createSingleProvider(cfg.agent.model.primary, cfg, ctx.credentials);
        const res = await llm.generateResponse({
          messages: [{ sessionId: "launch", role: "user", content: "Reply with '7A ready' only." }],
        });
        console.log(`${tui.green("✓")} Live test passed (${cfg.agent.model.primary}): ${res.content ?? "OK"}`);
      } catch (err: unknown) {
        console.warn(
          `${tui.amber("⚠")} Live test warning: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    console.log();
    return renderBox(
      "7A Ready",
      [
        { label: "Primary LLM", value: tui.white(cfg.agent.model.primary) },
        { label: "Fallbacks", value: cfg.agent.model.fallbacks.join(", ") || tui.gray("(none)") },
        { label: "Permissions", value: cfg.security.permissionMode === "trusted" ? tui.green("trusted") : tui.amber("standard") },
        { label: "Telegram", value: cfg.channels.telegram.enabled ? tui.green("● enabled") : tui.gray("disabled") },
        { label: "Config File", value: tui.gray(ctx.configPath) },
      ],
      "Next: run `7a gateway start` in Terminal 1, then `7a chat` in Terminal 2",
      "green"
    );
  } finally {
    rl.close();
  }
}

export async function runConfigureCommand(
  ctx: CliRuntimeContext,
  args: string[]
): Promise<string> {
  const sectionIdx = args.indexOf("--section");
  let section = sectionIdx !== -1 ? args[sectionIdx + 1]?.toLowerCase() : undefined;

  const rl = readline.createInterface({ input, output });
  try {
    const cfg = await ctx.configService.load();
    const sections = ["model", "gateway", "quota", "security", "telegram"] as const;

    if (!section) {
      console.log();
      console.log(
        renderBox("7A Configure — Select Section", [
          `  ${tui.white("[1]")} model      ${tui.gray("Primary LLM & fallbacks")}`,
          `  ${tui.white("[2]")} gateway    ${tui.gray("Local WebSocket host/port")}`,
          `  ${tui.white("[3]")} quota      ${tui.gray("Daily & per-turn token/request limits")}`,
          `  ${tui.white("[4]")} security   ${tui.gray("trusted/standard mode, dry-run & allowed folders")}`,
          `  ${tui.white("[5]")} telegram   ${tui.gray("Remote phone bot enable/disable & allowlist")}`,
        ])
      );
      const rawChoice = (await rl.question("Section [1-5 or name]: ")).trim().toLowerCase();
      const num = Number(rawChoice);
      section =
        Number.isInteger(num) && num >= 1 && num <= sections.length
          ? sections[num - 1]!
          : rawChoice;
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
    } else if (section === "quota") {
      const parseNullablePositiveInt = (raw: string): number | null | undefined => {
        if (!raw) return undefined;
        if (raw === "null") return null;
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw new AppError(
            `Invalid quota value '${raw}'. Enter a positive integer or 'null'.`,
            400,
            "VALIDATION_ERROR"
          );
        }
        return parsed;
      };
      const dailyTok = parseNullablePositiveInt(
        (await rl.question(`Daily max tokens (or 'null') [${cfg.quota.dailyMaxTokens ?? "null"}]: `)).trim()
      );
      if (dailyTok !== undefined) cfg.quota.dailyMaxTokens = dailyTok;
      const dailyReq = parseNullablePositiveInt(
        (await rl.question(`Daily max requests (or 'null') [${cfg.quota.dailyMaxRequests ?? "null"}]: `)).trim()
      );
      if (dailyReq !== undefined) cfg.quota.dailyMaxRequests = dailyReq;
      const turnTok = parseNullablePositiveInt(
        (await rl.question(`Per-turn max tokens (or 'null') [${cfg.quota.perTurnMaxTokens ?? "null"}]: `)).trim()
      );
      if (turnTok !== undefined) cfg.quota.perTurnMaxTokens = turnTok;
      const turnSteps = parseNullablePositiveInt(
        (await rl.question(`Per-turn max steps (or 'null') [${cfg.quota.perTurnMaxSteps ?? "null"}]: `)).trim()
      );
      if (turnSteps !== undefined) cfg.quota.perTurnMaxSteps = turnSteps;
    } else if (section === "security") {
      const mode = (
        await rl.question(`Permission mode (trusted/standard) [${cfg.security.permissionMode}]: `)
      ).trim();
      if (mode === "standard" || mode === "trusted") cfg.security.permissionMode = mode;
      const dry = (await rl.question(`Dry run (true/false) [${cfg.security.dryRun}]: `)).trim();
      if (dry === "true" || dry === "false") cfg.security.dryRun = dry === "true";
      const extraPaths = (
        await rl.question("Allowed local paths (comma-separated, Enter to keep current): ")
      ).trim();
      if (extraPaths) {
        cfg.security.allowedPaths = extraPaths
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      }
    } else if (section === "telegram") {
      const enabled = (
        await rl.question(`Enable Telegram channel (true/false) [${cfg.channels.telegram.enabled}]: `)
      ).trim();
      if (enabled === "true" || enabled === "false") {
        cfg.channels.telegram.enabled = enabled === "true";
      }
      const tgToken = (
        await rl.question("Bot Token (leave blank to keep existing): ")
      ).trim();
      if (tgToken) await ctx.credentials.setTelegramToken(tgToken);
      const tgId = (
        await rl.question("Add allowed numeric User ID (optional): ")
      ).trim();
      if (tgId) {
        const parsedId = Number(tgId);
        if (Number.isInteger(parsedId) && parsedId > 0 && !cfg.channels.telegram.allowedUserIds.includes(parsedId)) {
          cfg.channels.telegram.allowedUserIds.push(parsedId);
        }
      }
    } else {
      throw new AppError(
        `Unknown section '${section}'. Choose: model, gateway, quota, security, telegram.`,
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
  const rows: string[] = [
    `Primary model:   ${tui.white(cfg.agent.model.primary)}`,
    `Fallbacks:       ${tui.gray(cfg.agent.model.fallbacks.join(", ") || "(none)")}`,
    "",
  ];

  for (const s of statuses) {
    const enabled = cfg.providers[s.provider]?.enabled;
    const dot = enabled ? tui.green("● enabled ") : tui.gray("○ disabled");
    const preset = DEFAULT_MODEL_BY_PROVIDER[s.provider];
    rows.push(
      `  ${s.provider.padEnd(11)} ${dot}  key: ${tui.white(s.masked.padEnd(14))} ${tui.gray(`(${s.source})`)}  ${tui.gray(`${s.provider}/${preset}`)}`
    );
  }
  return renderBox(
    "7A Models & Providers",
    rows,
    "Switch with: 7a models set <provider>/<model> · 7a launch"
  );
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
        label: "Quota",
        value: `${tui.white(cfg.quota.dailyMaxTokens !== null ? `${cfg.quota.dailyMaxTokens} tok/day` : "unlimited tok/day")} · ${tui.white(cfg.quota.dailyMaxRequests !== null ? `${cfg.quota.dailyMaxRequests} req/day` : "unlimited req/day")}`,
      },
      {
        label: "Security",
        value: `${cfg.security.permissionMode === "trusted" ? tui.green("trusted") : tui.amber("standard")}${cfg.security.dryRun ? tui.red(" (dry-run)") : ""} · ${tui.white(String(cfg.security.allowedPaths.length))} dirs`,
      },
      {
        label: "Today",
        value: `${tui.white(String(stats.agentTurns))} turns · ${tui.white(String(stats.totalTokens))} tokens · ${tui.white(String(stats.totalRequests))} req`,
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
  const rows: string[] = [];
  for (const file of files) {
    const id = file.replace(/\.jsonl$/, "");
    const msgs = await transcript.read(id);
    const stat = await fs.stat(path.join(ctx.paths.sessionsDir, file));
    rows.push(
      `${tui.white(id.padEnd(22))} ${tui.green(String(msgs.length).padStart(4))} msgs   ${tui.gray(stat.mtime.toISOString().slice(0, 19))}`
    );
  }
  return renderBox("7A Sessions", rows, "Inspect a session: 7a sessions show <id>");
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

    if (sub === "pending") {
      const pending = await memoryFile.listPending();
      if (pending.length === 0) return "No pending memory facts.";
      return pending
        .map((f) => `- [${f.id}] (${f.category}, imp=${f.importance}) ${f.text}`)
        .join("\n");
    }

    if (sub === "approve") {
      const id = args[1]?.trim();
      if (!id) throw new AppError("Usage: 7a memory approve <id>", 400, "VALIDATION_ERROR");
      const approved = await memoryFile.approvePending(id);
      if (!approved) {
        throw new AppError(`Pending memory fact '${id}' not found.`, 404, "NOT_FOUND");
      }
      sqlite.upsertFact(approved, "MEMORY.md");
      return `✅ Approved memory fact [${approved.id}] into MEMORY.md and indexed it.`;
    }

    if (sub === "reject") {
      const id = args[1]?.trim();
      if (!id) throw new AppError("Usage: 7a memory reject <id>", 400, "VALIDATION_ERROR");
      const removed = await memoryFile.rejectPending(id);
      if (!removed) {
        throw new AppError(`Pending memory fact '${id}' not found.`, 404, "NOT_FOUND");
      }
      return `🗑️ Rejected pending memory fact [${id}].`;
    }

    const [facts, pending] = await Promise.all([memoryFile.listFacts(), memoryFile.listPending()]);
    return renderBox("7A Memory Status", [
      { label: "MEMORY.md", value: `${tui.green(String(facts.length))} verified facts` },
      { label: "Pending", value: `${tui.amber(String(pending.length))} quarantined facts` },
      { label: "SQLite", value: tui.gray(ctx.paths.sqliteIndexPath) },
    ]);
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

  const rows: string[] = [];
  for (const dir of dirs) {
    try {
      const raw = await fs.readFile(path.join(ctx.paths.skillsDir, dir.name, "SKILL.md"), "utf-8");
      const parsed = parseSkillMarkdown(raw, dir.name);
      const verified = await lockService.verify(dir.name, raw);
      const tag = verified ? tui.green("✓ verified  ") : tui.amber("⚠ unapproved");
      rows.push(`${tui.white(dir.name.padEnd(18))} [${tag}] ${tui.gray(parsed.description)}`);
    } catch {
      rows.push(`${tui.white(dir.name.padEnd(18))} [${tui.red("✗ missing SKILL.md")}]`);
    }
  }
  return renderBox(
    "7A Installed Skills",
    rows,
    "Approve or inspect: 7a skills approve <name> · 7a skills info <name>"
  );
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

  if (sub === "pause") {
    const idOrName = args[1];
    if (!idOrName) throw new AppError("Usage: 7a cron pause <id|name>", 400, "VALIDATION_ERROR");
    const paused = await cron.pause(idOrName);
    return paused ? `⏸ Paused cron job '${idOrName}'.` : `⚠️ Cron job '${idOrName}' not found.`;
  }

  if (sub === "resume") {
    const idOrName = args[1];
    if (!idOrName) throw new AppError("Usage: 7a cron resume <id|name>", 400, "VALIDATION_ERROR");
    const resumed = await cron.resume(idOrName);
    return resumed ? `▶ Resumed cron job '${idOrName}'.` : `⚠️ Cron job '${idOrName}' not found.`;
  }

  if (sub === "run-now") {
    const idOrName = args[1];
    if (!idOrName) throw new AppError("Usage: 7a cron run-now <id|name>", 400, "VALIDATION_ERROR");
    const jobs = await cron.list();
    const target = jobs.find((j) => j.id === idOrName || j.name === idOrName);
    if (!target) return `⚠️ Cron job '${idOrName}' not found.`;
    return `ℹ️ Job '${target.name}' (${target.id}) is configured. Triggering immediate runs requires the running daemon.`;
  }

  if (sub === "history") {
    const idOrName = args[1];
    if (!idOrName) throw new AppError("Usage: 7a cron history <id|name>", 400, "VALIDATION_ERROR");
    const history = await cron.history(idOrName);
    if (history === null) return `⚠️ Cron job '${idOrName}' not found.`;
    if (history.length === 0) return `No run history recorded for cron job '${idOrName}'.`;
    return renderBox(
      `7A Cron History (${idOrName})`,
      history.map(
        (h) =>
          `${tui.gray(h.ts.slice(0, 19))} [${h.status}] ${tui.gray(`${h.durationMs}ms`)}${h.error ? ` ${tui.red(h.error)}` : ""}`
      )
    );
  }

  const jobs = await cron.list();
  if (jobs.length === 0) return "No scheduled cron jobs configured.";
  return renderBox(
    "7A Scheduled Cron Jobs",
    jobs.map(
      (j) =>
        `${tui.white(j.id)} (${tui.white(j.name)}) ${tui.green(`[${j.schedule}]`)} ${j.enabled ? "" : tui.gray("[paused] ")}${tui.gray(`runs=${j.runCount} last=${j.lastStatus ?? "never"}`)}`
    ),
    'Add job: 7a cron add <name> "@every 30m" "<prompt>"'
  );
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
  return renderBox(
    `7A Audit Logs (last ${entries.length})`,
    entries.map(
      (e) =>
        `${tui.gray(e.ts?.slice(0, 19) ?? "")} ${tui.white(`[${e.event}]`)}${e.tool ? ` ${tui.green(`tool=${e.tool}`)}` : ""}${e.error ? ` ${tui.red(`err=${e.error}`)}` : ""}`
    )
  );
}

const KNOWN_CLI_COMMANDS = [
  "launch",
  "setup",
  "configure",
  "config",
  "models",
  "doctor",
  "health",
  "gateway",
  "daemon",
  "chat",
  "status",
  "sessions",
  "memory",
  "skills",
  "cron",
  "telegram",
  "logs",
  "stats",
  "index",
] as const;

function editDistance(a: string, b: string): number {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0)
  );
  for (let i = 0; i <= a.length; i++) dp[i]![0] = i;
  for (let j = 0; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost
      );
    }
  }
  return dp[a.length]![b.length]!;
}

/**
 * Suggests the closest valid 7A CLI command for common typos like `lanuch` -> `launch`.
 */
export function suggestCommand(unknownCmd: string): string | null {
  const clean = unknownCmd.trim().toLowerCase();
  if (!clean) return null;
  let best: string | null = null;
  let bestDist = 3;
  for (const candidate of KNOWN_CLI_COMMANDS) {
    const d = editDistance(clean, candidate);
    if (d < bestDist) {
      bestDist = d;
      best = candidate;
    }
  }
  return best;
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
