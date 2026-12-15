import { AppError } from "../errors/app-error.js";
import { redactSecrets } from "../security/redact.js";
import { LLMProvider, LLMRequest, LLMResponse } from "./llm.interface.js";

export interface FallbackCandidate {
  ref: string;
  provider: LLMProvider;
}

/**
 * Tries the primary model/provider first and automatically fails over down
 * the configured fallback chain if an API call fails or times out.
 */
export class FallbackLLMProvider implements LLMProvider {
  public readonly name: string;
  public lastUsedRef: string;

  constructor(private readonly candidates: FallbackCandidate[]) {
    if (candidates.length === 0) {
      throw new AppError(
        "FallbackLLMProvider requires at least one candidate provider.",
        400,
        "VALIDATION_ERROR"
      );
    }
    this.name = candidates[0]!.provider.name;
    this.lastUsedRef = candidates[0]!.ref;
  }

  async generateResponse(request: LLMRequest): Promise<LLMResponse> {
    let lastError: unknown;

    for (let i = 0; i < this.candidates.length; i++) {
      const candidate = this.candidates[i]!;
      try {
        const res = await candidate.provider.generateResponse(request);
        this.lastUsedRef = candidate.ref;
        return res;
      } catch (err: unknown) {
        lastError = err;
        const hasNext = i < this.candidates.length - 1;
        if (hasNext) {
          console.warn(
            `[FallbackLLMProvider] '${candidate.ref}' failed (${JSON.stringify(
              redactSecrets(err instanceof Error ? err.message : err)
            )}); failing over to '${this.candidates[i + 1]!.ref}'.`
          );
        }
      }
    }

    throw lastError;
  }
}
