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
import { CredentialsService } from "../config/credentials.js";
import { AppError } from "../errors/app-error.js";
import { createSingleProvider } from "../llm/provider.factory.js";
import { MemoryFileService } from "../workspace/memory-file.js";
import { SqliteIndexService } from "../workspace/sqlite-index.js";
import { LaneQueue } from "../queue/lane-queue.js";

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
  cfg.budget.monthlyBudgetInr = legacyEnv.MONTHLY_BUDGET_INR;
  cfg.security.dryRun = legacyEnv.DRY_RUN;

  if (legacyEnv.LLM_API_KEY && prov !== "mock" && prov !== "ollama") {
    await ctx.credentials.setApiKey(prov, legacyEnv.LLM_API_KEY);
  }

  return ctx.configService.save(cfg);
}

export async function runOnboardCommand(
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
    console.log("\n🛠️  7A Interactive Onboarding Wizard (OpenClaw / Hermes Style)\n");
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

    await ctx.configService.save(cfg);

    const testAnswer = (
      await rl.question("Run a live test completion now? (y/N): ")
    ).trim().toLowerCase();

    if (testAnswer === "y" || testAnswer === "yes") {
      try {
        const llm = await createSingleProvider(cfg.agent.model.primary, cfg, ctx.credentials);
        const res = await llm.generateResponse({
          messages: [{ sessionId: "onboard", role: "user", content: "Reply with '7A ready' only." }],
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
        ? `\n⚠️  No API key found for '${parsed.provider}'. Run \`7a onboard\` or set ${parsed.provider.toUpperCase()}_API_KEY.`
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
  const checks: string[] = ["7A System Doctor", "---------------------------------"];
  let healthy = true;

  // 1. Config check
  let cfg: SevenAConfig;
  try {
    cfg = await ctx.configService.load();
    checks.push(`✅ Config (${ctx.configPath}): valid (primary = ${cfg.agent.model.primary})`);
  } catch (err: unknown) {
    healthy = false;
    checks.push(`❌ Config error: ${err instanceof Error ? err.message : String(err)}`);
    return { healthy, report: checks.join("\n") };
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
      checks.push(`❌ Model ${ref}: missing API key (run \`7a onboard\`)`);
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

  return { healthy, report: checks.join("\n") };
}
