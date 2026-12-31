import { AppError } from "../errors/app-error.js";

export type LanePriority = "interactive" | "confirmation" | "background";

const PRIORITY_RANK: Record<LanePriority, number> = {
  interactive: 0,
  confirmation: 1,
  background: 2,
};

export interface LaneQueueOptions {
  maxQueueDepth?: number;
  defaultConcurrency?: number;
  laneConcurrency?: Record<string, number>;
}

export interface EnqueueOptions {
  priority?: LanePriority;
  signal?: AbortSignal;
  timeoutMs?: number;
  onQueued?: (position: number) => void;
}

export interface LaneStats {
  queued: number;
  active: number;
  completed: number;
  failed: number;
  cancelled: number;
  timedOut: number;
}

export interface QueueStats {
  draining: boolean;
  activeLaneCount: number;
  totalQueued: number;
  totalActive: number;
  completed: number;
  failed: number;
  cancelled: number;
  timedOut: number;
  lanes: Record<string, LaneStats>;
}

interface PendingJob {
  seq: number;
  priorityRank: number;
  start: () => void;
  cancelFromAbort: () => void;
  signal?: AbortSignal | undefined;
}

interface LaneRuntime {
  active: number;
  pending: PendingJob[];
  completed: number;
  failed: number;
  cancelled: number;
  timedOut: number;
}

export class LaneQueue {
  private readonly maxQueueDepth: number;
  private readonly defaultConcurrency: number;
  private readonly laneConcurrency: Map<string, number>;
  private readonly lanes = new Map<string, LaneRuntime>();
  private readonly drainWaiters: Array<() => void> = [];
  private seq = 0;
  private draining = false;
  private completed = 0;
  private failed = 0;
  private cancelled = 0;
  private timedOut = 0;

  constructor(options: LaneQueueOptions = {}) {
    this.maxQueueDepth = options.maxQueueDepth ?? 10;
    this.defaultConcurrency = Math.max(1, options.defaultConcurrency ?? 1);
    this.laneConcurrency = new Map<string, number>();
    if (options.laneConcurrency) {
      for (const [lane, limit] of Object.entries(options.laneConcurrency)) {
        this.laneConcurrency.set(lane, Math.max(1, limit));
      }
    }
  }

  private getOrCreateLane(lane: string): LaneRuntime {
    let runtime = this.lanes.get(lane);
    if (!runtime) {
      runtime = {
        active: 0,
        pending: [],
        completed: 0,
        failed: 0,
        cancelled: 0,
        timedOut: 0,
      };
      this.lanes.set(lane, runtime);
    }
    return runtime;
  }

  private concurrencyFor(lane: string): number {
    return this.laneConcurrency.get(lane) ?? this.defaultConcurrency;
  }

  getDepth(lane: string): number {
    const runtime = this.lanes.get(lane);
    return runtime ? runtime.active + runtime.pending.length : 0;
  }

  getActiveLaneCount(): number {
    let count = 0;
    for (const runtime of this.lanes.values()) {
      if (runtime.active + runtime.pending.length > 0) {
        count += 1;
      }
    }
    return count;
  }

  private getTotalInFlight(): number {
    let total = 0;
    for (const runtime of this.lanes.values()) {
      total += runtime.active + runtime.pending.length;
    }
    return total;
  }

  private notifyDrainersIfIdle(): void {
    if (this.getTotalInFlight() > 0 || this.drainWaiters.length === 0) {
      return;
    }
    const waiters = this.drainWaiters.splice(0, this.drainWaiters.length);
    for (const resolve of waiters) {
      resolve();
    }
  }

  private pump(lane: string): void {
    const runtime = this.lanes.get(lane);
    if (!runtime) return;

    const limit = this.concurrencyFor(lane);
    while (runtime.active < limit && runtime.pending.length > 0) {
      const next = runtime.pending.shift()!;
      if (next.signal) {
        next.signal.removeEventListener("abort", next.cancelFromAbort);
      }
      next.start();
    }

    if (runtime.active === 0 && runtime.pending.length === 0) {
      this.notifyDrainersIfIdle();
    }
  }

  enqueue<T>(
    lane: string,
    job: (signal?: AbortSignal) => Promise<T>,
    options: EnqueueOptions = {}
  ): Promise<T> {
    if (this.draining) {
      return Promise.reject(
        new AppError("Queue is draining and rejecting new jobs.", 503, "ACTION_CANCELLED")
      );
    }

    const runtime = this.getOrCreateLane(lane);

    if (options.signal?.aborted) {
      runtime.cancelled += 1;
      this.cancelled += 1;
      return Promise.reject(
        new AppError(`Job in lane '${lane}' was cancelled before execution.`, 499, "ACTION_CANCELLED")
      );
    }

    const currentDepth = runtime.active + runtime.pending.length;
    if (currentDepth >= this.maxQueueDepth) {
      return Promise.reject(
        new AppError(
          `Lane '${lane}' queue is full(max: ${this.maxQueueDepth})`,
          429,
          "QUEUE_FULL"
        )
      );
    }

    const priorityRank = PRIORITY_RANK[options.priority ?? "interactive"];
    const seq = ++this.seq;

    return new Promise<T>((resolve, reject) => {
      let settled = false;

      const start = (): void => {
        runtime.active += 1;

        const jobController = new AbortController();
        let timeoutHandle: NodeJS.Timeout | null = null;
        let onExternalAbort: (() => void) | null = null;

        const cleanup = (): void => {
          if (timeoutHandle) {
            clearTimeout(timeoutHandle);
            timeoutHandle = null;
          }
          if (options.signal && onExternalAbort) {
            options.signal.removeEventListener("abort", onExternalAbort);
            onExternalAbort = null;
          }
        };

        const releaseSlot = (): void => {
          runtime.active = Math.max(0, runtime.active - 1);
          this.pump(lane);
          this.notifyDrainersIfIdle();
        };

        if (options.signal) {
          onExternalAbort = () => {
            jobController.abort();
          };
          if (options.signal.aborted) {
            jobController.abort();
          } else {
            options.signal.addEventListener("abort", onExternalAbort, { once: true });
          }
        }

        if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
          timeoutHandle = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            jobController.abort();
            runtime.timedOut += 1;
            this.timedOut += 1;
            releaseSlot();
            reject(
              new AppError(
                `Job in lane '${lane}' timed out after ${options.timeoutMs}ms.`,
                504,
                "TIMEOUT"
              )
            );
          }, options.timeoutMs);
          timeoutHandle.unref();
        }

        const effectiveSignal =
          options.signal || (options.timeoutMs !== undefined && options.timeoutMs > 0)
            ? jobController.signal
            : undefined;

        Promise.resolve()
          .then(() => job(effectiveSignal))
          .then(
            (value) => {
              if (settled) return;
              settled = true;
              cleanup();
              runtime.completed += 1;
              this.completed += 1;
              releaseSlot();
              resolve(value);
            },
            (err: unknown) => {
              if (settled) return;
              settled = true;
              cleanup();
              runtime.failed += 1;
              this.failed += 1;
              releaseSlot();
              reject(err);
            }
          );
      };

      const limit = this.concurrencyFor(lane);
      if (runtime.active < limit && runtime.pending.length === 0) {
        start();
        return;
      }

      const pendingEntry: PendingJob = {
        seq,
        priorityRank,
        start,
        signal: options.signal,
        cancelFromAbort: () => {
          if (settled) return;
          settled = true;
          const idx = runtime.pending.indexOf(pendingEntry);
          if (idx !== -1) {
            runtime.pending.splice(idx, 1);
          }
          runtime.cancelled += 1;
          this.cancelled += 1;
          this.notifyDrainersIfIdle();
          reject(
            new AppError(`Job in lane '${lane}' was cancelled while queued.`, 499, "ACTION_CANCELLED")
          );
        },
      };

      let insertIdx = runtime.pending.length;
      for (let i = 0; i < runtime.pending.length; i++) {
        const candidate = runtime.pending[i]!;
        if (
          priorityRank < candidate.priorityRank ||
          (priorityRank === candidate.priorityRank && seq < candidate.seq)
        ) {
          insertIdx = i;
          break;
        }
      }
      runtime.pending.splice(insertIdx, 0, pendingEntry);

      if (options.signal) {
        options.signal.addEventListener("abort", pendingEntry.cancelFromAbort, { once: true });
      }

      options.onQueued?.(insertIdx + 1);
    });
  }

  async drain(timeoutMs = 5_000): Promise<{ drained: boolean; remaining: number }> {
    this.draining = true;
    const initialRemaining = this.getTotalInFlight();
    if (initialRemaining === 0) {
      return { drained: true, remaining: 0 };
    }

    await new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        const idx = this.drainWaiters.indexOf(finish);
        if (idx !== -1) {
          this.drainWaiters.splice(idx, 1);
        }
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref();
      this.drainWaiters.push(finish);
    });

    const remaining = this.getTotalInFlight();
    return { drained: remaining === 0, remaining };
  }

  stats(): QueueStats {
    const laneSnapshot: Record<string, LaneStats> = {};
    let totalQueued = 0;
    let totalActive = 0;
    let activeLaneCount = 0;

    for (const [lane, runtime] of this.lanes.entries()) {
      const queued = runtime.pending.length;
      const active = runtime.active;
      if (queued + active > 0) {
        activeLaneCount += 1;
      }
      totalQueued += queued;
      totalActive += active;
      laneSnapshot[lane] = {
        queued,
        active,
        completed: runtime.completed,
        failed: runtime.failed,
        cancelled: runtime.cancelled,
        timedOut: runtime.timedOut,
      };
    }

    return {
      draining: this.draining,
      activeLaneCount,
      totalQueued,
      totalActive,
      completed: this.completed,
      failed: this.failed,
      cancelled: this.cancelled,
      timedOut: this.timedOut,
      lanes: laneSnapshot,
    };
  }
}
