import { AppError } from "../errors/app-error.js";
import { createNoopLogger, Logger } from "../observability/logger.js";
import { AuditLogService } from "../workspace/audit-log.js";
import { classifyThrownError } from "./http-helpers.js";
import {
  LLMError,
  LLMErrorKind,
  LLMProvider,
  LLMRequest,
  LLMResponse,
  LLMStreamChunk,
} from "./llm.interface.js";

export type CircuitState = "closed" | "open" | "half-open";

export interface CandidateCircuitSnapshot {
  ref: string;
  provider: string;
  state: CircuitState;
  failures: number;
  openUntil: number;
  lastErrorKind?: LLMErrorKind | undefined;
}

export interface FallbackCandidate {
  ref: string;
  provider: LLMProvider;
}

export interface FallbackLLMProviderOptions {
  failureThreshold?: number | undefined;
  baseCooldownMs?: number | undefined;
  maxCooldownMs?: number | undefined;
  authCooldownMs?: number | undefined;
  jitterRatio?: number | undefined;
  randomFn?: (() => number) | undefined;
  nowFn?: (() => number) | undefined;
  logger?: Logger | undefined;
  auditlog?: AuditLogService | undefined;
  failoverOnAuth?: boolean | undefined;
}

interface InternalCircuit {
  state: CircuitState;
  failures: number;
  openCount: number;
  openUntil: number;
  lastErrorKind?: LLMErrorKind | undefined;
}

const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_BASE_COOLDOWN_MS = 10_000;
const DEFAULT_MAX_COOLDOWN_MS = 300_000;
const DEFAULT_AUTH_COOLDOWN_MS = 300_000;
const DEFAULT_JITTER_RATIO = 0.2;

/**
 * Tries the primary model/provider first and fails over down the configured
 * fallback chain on retryable errors with per-candidate circuit breakers.
 */
export class FallbackLLMProvider implements LLMProvider {
  public readonly name: string;
  public lastUsedRef: string;

  private readonly circuits: InternalCircuit[];
  private readonly failureThreshold: number;
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly authCooldownMs: number;
  private readonly jitterRatio: number;
  private readonly randomFn: () => number;
  private readonly nowFn: () => number;
  private readonly logger: Logger;
  private readonly auditlog?: AuditLogService | undefined;
  private readonly failoverOnAuth: boolean;

  constructor(
    private readonly candidates: FallbackCandidate[],
    options?: FallbackLLMProviderOptions
  ) {
    if (candidates.length === 0) {
      throw new AppError(
        "FallbackLLMProvider requires at least one candidate provider.",
        400,
        "VALIDATION_ERROR"
      );
    }
    this.name = candidates[0]!.provider.name;
    this.lastUsedRef = candidates[0]!.ref;
    this.circuits = candidates.map(() => ({
      state: "closed",
      failures: 0,
      openCount: 0,
      openUntil: 0,
    }));
    this.failureThreshold = options?.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    this.baseCooldownMs = options?.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS;
    this.maxCooldownMs = options?.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS;
    this.authCooldownMs = options?.authCooldownMs ?? DEFAULT_AUTH_COOLDOWN_MS;
    this.jitterRatio = options?.jitterRatio ?? DEFAULT_JITTER_RATIO;
    this.randomFn = options?.randomFn ?? Math.random;
    this.nowFn = options?.nowFn ?? Date.now;
    this.logger = options?.logger ?? createNoopLogger();
    this.auditlog = options?.auditlog;
    this.failoverOnAuth = options?.failoverOnAuth ?? false;
  }

  getCircuitStates(): CandidateCircuitSnapshot[] {
    return this.candidates.map((candidate, idx) => {
      const c = this.circuits[idx]!;
      return {
        ref: candidate.ref,
        provider: candidate.provider.name,
        state: c.state,
        failures: c.failures,
        openUntil: c.openUntil,
        ...(c.lastErrorKind !== undefined ? { lastErrorKind: c.lastErrorKind } : {}),
      };
    });
  }

  private isCandidateOpen(idx: number, now: number): boolean {
    const circuit = this.circuits[idx]!;
    if (circuit.state !== "open") return false;
    if (now < circuit.openUntil) return true;
    circuit.state = "half-open";
    return false;
  }

  private recordSuccess(idx: number): void {
    const circuit = this.circuits[idx]!;
    circuit.state = "closed";
    circuit.failures = 0;
    circuit.openCount = 0;
    circuit.openUntil = 0;
    delete circuit.lastErrorKind;
    this.lastUsedRef = this.candidates[idx]!.ref;
  }

  private openCircuit(idx: number, cooldownMs: number, kind: LLMErrorKind): void {
    const circuit = this.circuits[idx]!;
    circuit.state = "open";
    circuit.openUntil = this.nowFn() + cooldownMs;
    circuit.lastErrorKind = kind;
  }

  private recordFailure(idx: number, err: LLMError): void {
    const circuit = this.circuits[idx]!;
    circuit.lastErrorKind = err.kind;

    if (err.kind === "auth") {
      circuit.failures += 1;
      circuit.openCount += 1;
      this.openCircuit(idx, this.authCooldownMs, err.kind);
      return;
    }

    if (!err.retryable) return;

    circuit.failures += 1;
    if (circuit.state === "half-open" || circuit.failures >= this.failureThreshold) {
      circuit.openCount += 1;
      const rawCooldown = Math.min(
        this.maxCooldownMs,
        this.baseCooldownMs * 2 ** (circuit.openCount - 1)
      );
      const jittered = Math.round(rawCooldown * (1 + this.randomFn() * this.jitterRatio));
      const cooldown =
        err.kind === "rate_limit" && err.retryAfterMs !== undefined
          ? Math.min(this.maxCooldownMs, Math.max(jittered, err.retryAfterMs))
          : Math.min(this.maxCooldownMs, jittered);
      this.openCircuit(idx, cooldown, err.kind);
    }
  }

  private async auditFailover(from: string, to: string, reason: string): Promise<void> {
    this.logger.warn("Failing over LLM provider", { from, to, reason });
    if (!this.auditlog) return;
    await this.auditlog.append({
      event: "llm_failover",
      metadata: { from, to, reason },
    });
  }

  private findNextRef(fromIdx: number): string | undefined {
    return this.candidates[fromIdx + 1]?.ref;
  }

  private enrichResponse(
    candidate: FallbackCandidate,
    res: LLMResponse,
    startedAt: number,
    fallbackFrom: string | undefined
  ): LLMResponse {
    return {
      ...res,
      provider: res.provider ?? candidate.provider.name,
      latencyMs: res.latencyMs ?? Date.now() - startedAt,
      ...(fallbackFrom !== undefined ? { fallbackFrom } : {}),
    };
  }

  private shouldFailover(err: LLMError): boolean {
    if (err.kind === "aborted" || err.kind === "bad_request" || err.kind === "context_length") {
      return false;
    }
    if (err.kind === "auth") {
      return this.failoverOnAuth;
    }
    return err.retryable;
  }

  async generateResponse(request: LLMRequest): Promise<LLMResponse> {
    let lastError: LLMError | undefined;
    let firstFailedRef: string | undefined;
    let attemptedAny = false;

    for (let i = 0; i < this.candidates.length; i++) {
      const candidate = this.candidates[i]!;
      const now = this.nowFn();

      if (this.isCandidateOpen(i, now)) {
        firstFailedRef ??= candidate.ref;
        const nextRef = this.findNextRef(i);
        if (nextRef) {
          await this.auditFailover(candidate.ref, nextRef, "circuit_open");
        }
        continue;
      }

      attemptedAny = true;
      const startedAt = Date.now();
      try {
        const res = await candidate.provider.generateResponse(request);
        this.recordSuccess(i);
        return this.enrichResponse(candidate, res, startedAt, firstFailedRef);
      } catch (rawErr: unknown) {
        const err = classifyThrownError(candidate.provider.name, rawErr, request.signal);
        lastError = err;
        this.recordFailure(i, err);

        if (!this.shouldFailover(err)) {
          throw err;
        }

        firstFailedRef ??= candidate.ref;
        const nextRef = this.findNextRef(i);
        if (nextRef) {
          await this.auditFailover(candidate.ref, nextRef, err.kind);
        }
      }
    }

    if (!attemptedAny || !lastError) {
      throw new LLMError("All LLM providers are unavailable (circuits open)", {
        kind: "transient",
        status: 503,
      });
    }

    throw lastError;
  }

  async *generateStream(request: LLMRequest): AsyncIterable<LLMStreamChunk> {
    let lastError: LLMError | undefined;
    let firstFailedRef: string | undefined;
    let attemptedAny = false;

    for (let i = 0; i < this.candidates.length; i++) {
      const candidate = this.candidates[i]!;
      const now = this.nowFn();

      if (this.isCandidateOpen(i, now)) {
        firstFailedRef ??= candidate.ref;
        const nextRef = this.findNextRef(i);
        if (nextRef) {
          await this.auditFailover(candidate.ref, nextRef, "circuit_open");
        }
        continue;
      }

      attemptedAny = true;
      const startedAt = Date.now();
      let emittedAny = false;

      try {
        if (candidate.provider.generateStream) {
          for await (const chunk of candidate.provider.generateStream(request)) {
            if (chunk.type === "done") {
              this.recordSuccess(i);
              yield {
                type: "done",
                response: this.enrichResponse(candidate, chunk.response, startedAt, firstFailedRef),
              };
              return;
            }
            emittedAny = true;
            yield chunk;
          }
          return;
        }

        const res = await candidate.provider.generateResponse(request);
        this.recordSuccess(i);
        if (res.type === "final" && res.content) {
          emittedAny = true;
          yield { type: "delta", text: res.content };
        }
        yield {
          type: "done",
          response: this.enrichResponse(candidate, res, startedAt, firstFailedRef),
        };
        return;
      } catch (rawErr: unknown) {
        const err = classifyThrownError(candidate.provider.name, rawErr, request.signal);
        lastError = err;
        this.recordFailure(i, err);

        // Once any chunk has been emitted, never retry on another provider.
        if (emittedAny || !this.shouldFailover(err)) {
          throw err;
        }

        firstFailedRef ??= candidate.ref;
        const nextRef = this.findNextRef(i);
        if (nextRef) {
          await this.auditFailover(candidate.ref, nextRef, err.kind);
        }
      }
    }

    if (!attemptedAny || !lastError) {
      throw new LLMError("All LLM providers are unavailable (circuits open)", {
        kind: "transient",
        status: 503,
      });
    }

    throw lastError;
  }
}
