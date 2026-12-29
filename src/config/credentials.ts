import fs from "node:fs/promises";
import { AppError } from "../errors/app-error.js";
import { atomicWrite } from "../workspace/memory-file.js";
import { PROVIDER_IDS, ProviderId } from "./config.service.js";

export type CredentialsMap = Partial<Record<ProviderId | "telegram", string>>;

const ENV_KEY_BY_PROVIDER: Record<ProviderId, string[]> = {
  gemini: ["GEMINI_API_KEY", "LLM_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  groq: ["GROQ_API_KEY"],
  ollama: [],
  mock: [],
};

export function maskSecret(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 8) return "****";
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

/**
 * Isolated credentials vault stored at ~/.7a/credentials.json (mode 0600).
 * Environment variables take precedence over stored credentials.
 */
export class CredentialsService {
  constructor(private readonly credentialsPath: string) {}

  async readAll(): Promise<CredentialsMap> {
    let raw: string;
    try {
      raw = await fs.readFile(this.credentialsPath, "utf-8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new AppError(
        "Credentials vault is corrupt or unreadable; refusing to overwrite.",
        500,
        "INTERNAL_ERROR"
      );
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AppError(
        "Credentials vault is corrupt or unreadable; refusing to overwrite.",
        500,
        "INTERNAL_ERROR"
      );
    }
    return parsed as CredentialsMap;
  }

  async getApiKey(provider: ProviderId): Promise<string | undefined> {
    for (const envVar of ENV_KEY_BY_PROVIDER[provider]) {
      const val = process.env[envVar]?.trim();
      if (val) return val;
    }
    const stored = await this.readAll();
    const val = stored[provider]?.trim();
    return val || undefined;
  }

  async setApiKey(provider: ProviderId, apiKey: string): Promise<void> {
    const all = await this.readAll();
    const clean = apiKey.trim();
    if (!clean) {
      delete all[provider];
    } else {
      all[provider] = clean;
    }
    await atomicWrite(this.credentialsPath, JSON.stringify(all, null, 2) + "\n");
  }

  async getTelegramToken(): Promise<string | undefined> {
    const envVal = process.env.TELEGRAM_BOT_TOKEN?.trim();
    if (envVal) return envVal;
    const stored = await this.readAll();
    const val = stored.telegram?.trim();
    return val || undefined;
  }

  async setTelegramToken(botToken: string): Promise<void> {
    const all = await this.readAll();
    const clean = botToken.trim();
    if (!clean) {
      delete all.telegram;
    } else {
      all.telegram = clean;
    }
    await atomicWrite(this.credentialsPath, JSON.stringify(all, null, 2) + "\n");
  }

  async listMaskedStatus(): Promise<
    Array<{ provider: ProviderId; configured: boolean; source: "env" | "vault" | "none"; masked: string }>
  > {
    const stored = await this.readAll();
    const out: Array<{
      provider: ProviderId;
      configured: boolean;
      source: "env" | "vault" | "none";
      masked: string;
    }> = [];

    for (const provider of PROVIDER_IDS) {
      let envVal: string | undefined;
      for (const envVar of ENV_KEY_BY_PROVIDER[provider]) {
        const candidate = process.env[envVar]?.trim();
        if (candidate) {
          envVal = candidate;
          break;
        }
      }

      if (envVal) {
        out.push({
          provider,
          configured: true,
          source: "env",
          masked: maskSecret(envVal),
        });
        continue;
      }

      const vaultVal = stored[provider]?.trim();
      if (vaultVal) {
        out.push({
          provider,
          configured: true,
          source: "vault",
          masked: maskSecret(vaultVal),
        });
        continue;
      }

      out.push({
        provider,
        configured: provider === "ollama" || provider === "mock",
        source: "none",
        masked: provider === "ollama" || provider === "mock" ? "local (no key)" : "not set",
      });
    }

    return out;
  }
}
