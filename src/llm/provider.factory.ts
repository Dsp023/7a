import { parseModelRef, ProviderId, SevenAConfig } from "../config/config.service.js";
import { CredentialsService } from "../config/credentials.js";
import { AppError } from "../errors/app-error.js";
import { createNoopLogger, Logger } from "../observability/logger.js";
import { AuditLogService } from "../workspace/audit-log.js";
import { AnthropicAdapter } from "./adapters/anthropic.adapter.js";
import { GeminiAdapter } from "./adapters/gemini.adapter.js";
import { OpenAICompatibleAdapter } from "./adapters/openai-compatible.adapter.js";
import { FallbackCandidate, FallbackLLMProvider } from "./fallback.provider.js";
import { LLMProvider } from "./llm.interface.js";
import { MockLLMProvider } from "./mock.provider.js";

const DEFAULT_BASE_URLS: Partial<Record<ProviderId, string>> = {
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/v1",
  groq: "https://api.groq.com/openai/v1",
  ollama: "http://localhost:11434/v1",
};

export interface SingleProviderOptions {
  logger?: Logger | undefined;
}

export interface ProviderFactoryOptions {
  logger?: Logger | undefined;
  auditlog?: AuditLogService | undefined;
  onInitWarning?: ((errors: string[]) => void) | undefined;
}

export async function createSingleProvider(
  modelRef: string,
  config: SevenAConfig,
  credentials: CredentialsService,
  options?: SingleProviderOptions
): Promise<LLMProvider> {
  const { provider, model } = parseModelRef(modelRef);
  const apiKey = await credentials.getApiKey(provider);
  const logger = options?.logger;

  switch (provider) {
    case "gemini": {
      if (!apiKey) {
        throw new AppError(
          "Gemini API key missing. Run `7a launch` or set GEMINI_API_KEY.",
          400,
          "VALIDATION_ERROR"
        );
      }
      return new GeminiAdapter({ apiKey, model, logger });
    }

    case "anthropic": {
      if (!apiKey) {
        throw new AppError(
          "Anthropic API key missing. Run `7a launch` or set ANTHROPIC_API_KEY.",
          400,
          "VALIDATION_ERROR"
        );
      }
      return new AnthropicAdapter({ apiKey, model, logger });
    }

    case "openai":
    case "openrouter":
    case "groq": {
      if (!apiKey) {
        throw new AppError(
          `API key missing for '${provider}'. Run \`7a launch\` or set ${provider.toUpperCase()}_API_KEY.`,
          400,
          "VALIDATION_ERROR"
        );
      }
      const baseUrl =
        config.providers[provider]?.baseUrl ?? DEFAULT_BASE_URLS[provider]!;
      return new OpenAICompatibleAdapter({
        providerName: provider,
        baseUrl,
        model,
        apiKey,
        extraHeaders:
          provider === "openrouter" ? { "X-Title": "7A Personal AI Agent" } : undefined,
        logger,
      });
    }

    case "ollama": {
      const baseUrl = config.providers.ollama?.baseUrl ?? DEFAULT_BASE_URLS.ollama!;
      return new OpenAICompatibleAdapter({
        providerName: "ollama",
        baseUrl,
        model,
        apiKey,
        logger,
      });
    }

    case "mock":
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
}

export async function createConfiguredLLMProvider(
  config: SevenAConfig,
  credentials: CredentialsService,
  options?: ProviderFactoryOptions
): Promise<LLMProvider> {
  const logger = options?.logger ?? createNoopLogger();
  const refs = [config.agent.model.primary, ...config.agent.model.fallbacks];
  const candidates: FallbackCandidate[] = [];
  const errors: string[] = [];

  for (const ref of refs) {
    try {
      const provider = await createSingleProvider(ref, config, credentials, {
        logger: options?.logger,
      });
      candidates.push({ ref, provider });
    } catch (err: unknown) {
      errors.push(`${ref}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (errors.length > 0) {
    logger.warn("One or more fallback LLM providers failed to initialize", { errors });
    options?.onInitWarning?.(errors);
  }

  if (candidates.length === 0) {
    throw new AppError(
      `No configured LLM provider could be initialized. ${errors.join("; ") || "Run `7a launch`."}`,
      400,
      "VALIDATION_ERROR"
    );
  }

  if (candidates.length === 1) {
    return candidates[0]!.provider;
  }

  return new FallbackLLMProvider(candidates, {
    logger: options?.logger,
    auditlog: options?.auditlog,
  });
}
