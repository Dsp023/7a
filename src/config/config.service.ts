import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AppError } from "../errors/app-error.js";
import { atomicWrite } from "../workspace/memory-file.js";

export const PROVIDER_IDS = [
  "gemini",
  "anthropic",
  "openai",
  "openrouter",
  "groq",
  "ollama",
  "mock",
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export const ProviderIdSchema = z.enum(PROVIDER_IDS);

export interface ParsedModelRef {
  provider: ProviderId;
  model: string;
}

/**
 * Parses "provider/model" references (splitting on the first slash
 * so multi-slash IDs like "openrouter/anthropic/claude-3.5-sonnet" stay intact).
 */
export function parseModelRef(ref: string): ParsedModelRef {
  const trimmed = ref.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) {
    throw new AppError(
      `Invalid model reference '${ref}'. Expected format: <provider>/<model> (e.g. anthropic/claude-3-7-sonnet-latest).`,
      400,
      "VALIDATION_ERROR"
    );
  }

  const rawProvider = trimmed.slice(0, slashIdx).toLowerCase();
  const model = trimmed.slice(slashIdx + 1).trim();
  const parsedProvider = ProviderIdSchema.safeParse(rawProvider);

  if (!parsedProvider.success || !model) {
    throw new AppError(
      `Unsupported provider '${rawProvider}'. Supported: ${PROVIDER_IDS.join(", ")}.`,
      400,
      "VALIDATION_ERROR"
    );
  }

  return { provider: parsedProvider.data, model };
}

const ProviderEntrySchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.string().url().optional(),
});

export const DEFAULT_ALLOWED_PATHS = [
  "~/.7a/workspace",
  "~/Desktop",
  "~/OneDrive/Desktop",
  "~/Documents",
  "~/Downloads",
];

export const SevenAConfigSchema = z.object({
  version: z.literal(1).default(1),
  agent: z
    .object({
      workspace: z.string().min(1).default("~/.7a/workspace"),
      model: z
        .object({
          primary: z.string().min(3).default("gemini/gemini-2.5-flash"),
          fallbacks: z.array(z.string().min(3)).default([]),
        })
        .default({ primary: "gemini/gemini-2.5-flash", fallbacks: [] }),
      compactionModel: z.string().min(3).optional(),
      maxIterations: z.number().int().min(1).max(50).default(25),
    })
    .default({
      workspace: "~/.7a/workspace",
      model: { primary: "gemini/gemini-2.5-flash", fallbacks: [] },
      maxIterations: 25,
    }),
  providers: z
    .object({
      gemini: ProviderEntrySchema.default({ enabled: false }),
      anthropic: ProviderEntrySchema.default({ enabled: false }),
      openai: ProviderEntrySchema.default({
        enabled: false,
        baseUrl: "https://api.openai.com/v1",
      }),
      openrouter: ProviderEntrySchema.default({
        enabled: false,
        baseUrl: "https://openrouter.ai/v1",
      }),
      groq: ProviderEntrySchema.default({
        enabled: false,
        baseUrl: "https://api.groq.com/openai/v1",
      }),
      ollama: ProviderEntrySchema.default({
        enabled: false,
        baseUrl: "http://localhost:11434/v1",
      }),
      mock: ProviderEntrySchema.default({ enabled: true }),
    })
    .default({
      gemini: { enabled: false },
      anthropic: { enabled: false },
      openai: { enabled: false, baseUrl: "https://api.openai.com/v1" },
      openrouter: { enabled: false, baseUrl: "https://openrouter.ai/v1" },
      groq: { enabled: false, baseUrl: "https://api.groq.com/openai/v1" },
      ollama: { enabled: false, baseUrl: "http://localhost:11434/v1" },
      mock: { enabled: true },
    }),
  gateway: z
    .object({
      host: z.string().default("127.0.0.1"),
      port: z.coerce.number().int().min(1).max(65535).default(7171),
    })
    .default({ host: "127.0.0.1", port: 7171 }),
  quota: z
    .object({
      dailyMaxTokens: z.number().int().positive().nullable().default(200_000),
      dailyMaxRequests: z.number().int().positive().nullable().default(500),
      perTurnMaxTokens: z.number().int().positive().nullable().default(50_000),
      perTurnMaxSteps: z.number().int().positive().nullable().default(25),
    })
    .default({
      dailyMaxTokens: 200_000,
      dailyMaxRequests: 500,
      perTurnMaxTokens: 50_000,
      perTurnMaxSteps: 25,
    }),
  security: z
    .object({
      permissionMode: z.enum(["standard", "trusted"]).default("standard"),
      dryRun: z.boolean().default(false),
      allowedPaths: z.array(z.string().min(1)).default(DEFAULT_ALLOWED_PATHS),
      shellEnvAllowlist: z.array(z.string().min(1)).default([]),
    })
    .default({
      permissionMode: "standard",
      dryRun: false,
      allowedPaths: DEFAULT_ALLOWED_PATHS,
      shellEnvAllowlist: [],
    }),
  channels: z
    .object({
      telegram: z
        .object({
          enabled: z.boolean().default(false),
          allowedUserIds: z.array(z.number().int().positive()).default([]),
          pollTimeoutSec: z.number().int().min(5).max(50).default(25),
        })
        .default({ enabled: false, allowedUserIds: [], pollTimeoutSec: 25 }),
    })
    .default({
      telegram: { enabled: false, allowedUserIds: [], pollTimeoutSec: 25 },
    }),
});

export type SevenAConfig = z.infer<typeof SevenAConfigSchema>;

export function createDefaultConfig(): SevenAConfig {
  return SevenAConfigSchema.parse({});
}

function coerceCliValue(raw: string): unknown {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  if (raw.startsWith("[") || raw.startsWith("{")) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

/**
 * Manages ~/.7a/7a.json persistent configuration cleanly separated from API secrets.
 */
export class ConfigService {
  constructor(private readonly configPath: string) {}

  get filePath(): string {
    return this.configPath;
  }

  async exists(): Promise<boolean> {
    try {
      await fs.access(this.configPath);
      return true;
    } catch {
      return false;
    }
  }

  async load(): Promise<SevenAConfig> {
    try {
      const raw = await fs.readFile(this.configPath, "utf-8");
      const json = JSON.parse(raw) as unknown;
      return SevenAConfigSchema.parse(json);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return createDefaultConfig();
      }
      if (err instanceof z.ZodError) {
        throw new AppError(
          `Invalid configuration in ${path.basename(this.configPath)}: ${err.issues[0]?.message ?? "schema error"}`,
          400,
          "VALIDATION_ERROR"
        );
      }
      throw err;
    }
  }

  async save(config: SevenAConfig): Promise<SevenAConfig> {
    const validated = SevenAConfigSchema.parse(config);
    // Validate model references upfront
    parseModelRef(validated.agent.model.primary);
    for (const fb of validated.agent.model.fallbacks) {
      parseModelRef(fb);
    }
    await atomicWrite(this.configPath, JSON.stringify(validated, null, 2) + "\n");
    return validated;
  }

  async setValue(dotPath: string, rawValue: string): Promise<SevenAConfig> {
    const parts = dotPath.split(".").filter(Boolean);
    if (parts.length === 0) {
      throw new AppError("Config key path cannot be empty.", 400, "VALIDATION_ERROR");
    }

    const config = (await this.load()) as unknown as Record<string, unknown>;
    let cursor: Record<string, unknown> = config;

    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      if (seg === "__proto__" || seg === "constructor" || seg === "prototype") {
        throw new AppError(`Invalid config segment '${seg}'.`, 400, "VALIDATION_ERROR");
      }
      const next = cursor[seg];
      if (!next || typeof next !== "object" || Array.isArray(next)) {
        cursor[seg] = {};
      }
      cursor = cursor[seg] as Record<string, unknown>;
    }

    const leaf = parts[parts.length - 1]!;
    if (leaf === "__proto__" || leaf === "constructor" || leaf === "prototype") {
      throw new AppError(`Invalid config key '${leaf}'.`, 400, "VALIDATION_ERROR");
    }
    cursor[leaf] = coerceCliValue(rawValue);

    const parsed = SevenAConfigSchema.safeParse(config);
    if (!parsed.success) {
      throw new AppError(
        `Invalid value for '${dotPath}': ${parsed.error.issues[0]?.message ?? "validation failed"}`,
        400,
        "VALIDATION_ERROR"
      );
    }

    return this.save(parsed.data);
  }
}
