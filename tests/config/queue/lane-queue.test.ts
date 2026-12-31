import { describe, expect, it } from "vitest";
import { LaneQueue } from "../../../src/queue/lane-queue.js";
import { AppError } from "../../../src/errors/app-error.js";

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("LaneQueue", () => {
  it("1. enforces strict FIFO ordering within the same lane", async () => {
    const queue = new LaneQueue();
    const events: string[] = [];

    const job1 = queue.enqueue("lane-A", async () => {
      events.push("job1:start");
      await delay(30);
      events.push("job1:end");
      return "first";
    });

    const job2 = queue.enqueue("lane-A", async () => {
      events.push("job2:start");
      events.push("job2:end");
      return "second";
    });

    const results = await Promise.all([job1, job2]);

    expect(results).toEqual(["first", "second"]);
    expect(events).toEqual([
      "job1:start",
      "job1:end",
      "job2:start",
      "job2:end",
    ]);
    expect(queue.getDepth("lane-A")).toBe(0);
    expect(queue.getActiveLaneCount()).toBe(0);
  });

  it("2. executes jobs in different lanes concurrently", async () => {
    const queue = new LaneQueue();
    const events: string[] = [];

    const laneA = queue.enqueue("lane-A", async () => {
      events.push("lane-A:start");
      await delay(30);
      events.push("lane-A:end");
      return "A";
    });

    const laneB = queue.enqueue("lane-B", async () => {
      events.push("lane-B:start");
      await delay(10);
      events.push("lane-B:end");
      return "B";
    });

    expect(queue.getActiveLaneCount()).toBe(2);

    const results = await Promise.all([laneA, laneB]);

    expect(results).toEqual(["A", "B"]);
    expect(events.indexOf("lane-B:start")).toBeLessThan(
      events.indexOf("lane-A:end")
    );
    expect(events.indexOf("lane-B:end")).toBeLessThan(
      events.indexOf("lane-A:end")
    );
    expect(queue.getActiveLaneCount()).toBe(0);
  });

  it("3. isolates errors so a failed job does not block subsequent jobs in the same lane", async () => {
    const queue = new LaneQueue();

    const failingJob = queue.enqueue("lane-A", async () => {
      await delay(15);
      throw new Error("Boom in job 1");
    });

    const healthyJob = queue.enqueue("lane-A", async () => {
      return "recovered";
    });

    await expect(failingJob).rejects.toThrow("Boom in job 1");
    await expect(healthyJob).resolves.toBe("recovered");

    await delay(0);
    expect(queue.getDepth("lane-A")).toBe(0);
    expect(queue.getActiveLaneCount()).toBe(0);
  });

  it("4. rejects with 429 QUEUE_FULL AppError when maxQueueDepth is exceeded", async () => {
    const queue = new LaneQueue({ maxQueueDepth: 2 });

    const job1 = queue.enqueue("lane-A", async () => {
      await delay(30);
      return 1;
    });

    const job2 = queue.enqueue("lane-A", async () => {
      await delay(30);
      return 2;
    });

    expect(queue.getDepth("lane-A")).toBe(2);

    await expect(
      queue.enqueue("lane-A", async () => 3)
    ).rejects.toMatchObject({
      name: "AppError",
      statusCode: 429,
      code: "QUEUE_FULL",
    });

    try {
      await queue.enqueue("lane-A", async () => 4);
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).statusCode).toBe(429);
      expect((err as AppError).code).toBe("QUEUE_FULL");
    }

    await expect(Promise.all([job1, job2])).resolves.toEqual([1, 2]);
    await delay(0);
    expect(queue.getDepth("lane-A")).toBe(0);
    expect(queue.getActiveLaneCount()).toBe(0);
  });

  it("5. orders queued jobs by priority (interactive > confirmation > background) with FIFO ties", async () => {
    const queue = new LaneQueue({ maxQueueDepth: 10 });
    const order: string[] = [];

    let releaseBlocker!: () => void;
    const blocker = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    const p0 = queue.enqueue("lane-P", async () => {
      order.push("blocker");
      await blocker;
    });
    const pBg1 = queue.enqueue(
      "lane-P",
      async () => {
        order.push("bg-1");
      },
      { priority: "background" }
    );
    const pConf = queue.enqueue(
      "lane-P",
      async () => {
        order.push("confirmation");
      },
      { priority: "confirmation" }
    );
    const pInt1 = queue.enqueue(
      "lane-P",
      async () => {
        order.push("interactive-1");
      },
      { priority: "interactive" }
    );
    const pInt2 = queue.enqueue(
      "lane-P",
      async () => {
        order.push("interactive-2");
      },
      { priority: "interactive" }
    );
    const pBg2 = queue.enqueue(
      "lane-P",
      async () => {
        order.push("bg-2");
      },
      { priority: "background" }
    );

    releaseBlocker();
    await Promise.all([p0, pBg1, pConf, pInt1, pInt2, pBg2]);

    expect(order).toEqual([
      "blocker",
      "interactive-1",
      "interactive-2",
      "confirmation",
      "bg-1",
      "bg-2",
    ]);
  });

  it("6. cancels pre-aborted and queued jobs via AbortSignal without blocking subsequent jobs", async () => {
    const queue = new LaneQueue();

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      queue.enqueue("lane-A", async () => "never", { signal: preAborted.signal })
    ).rejects.toMatchObject({ name: "AppError", code: "ACTION_CANCELLED" });

    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = queue.enqueue("lane-A", async () => {
      await gate;
      return "first";
    });

    const secondCtrl = new AbortController();
    const second = queue.enqueue("lane-A", async () => "second", {
      signal: secondCtrl.signal,
    });
    const third = queue.enqueue("lane-A", async () => "third");

    secondCtrl.abort();
    await expect(second).rejects.toMatchObject({
      name: "AppError",
      code: "ACTION_CANCELLED",
    });

    releaseFirst();
    await expect(first).resolves.toBe("first");
    await expect(third).resolves.toBe("third");

    const stats = queue.stats();
    expect(stats.completed).toBe(2);
    expect(stats.cancelled).toBe(2);
  });

  it("7. enforces per-job timeoutMs and releases the lane slot", async () => {
    const queue = new LaneQueue();

    const slow = queue.enqueue(
      "lane-T",
      async (signal) => {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        return "too-late";
      },
      { timeoutMs: 30 }
    );

    const followUp = queue.enqueue("lane-T", async () => "recovered");

    await expect(slow).rejects.toMatchObject({
      name: "AppError",
      code: "TIMEOUT",
    });
    await expect(followUp).resolves.toBe("recovered");

    const stats = queue.stats();
    expect(stats.timedOut).toBe(1);
    expect(stats.completed).toBe(1);
  });

  it("8. supports configurable per-lane concurrency and onQueued position callbacks", async () => {
    const queue = new LaneQueue({
      defaultConcurrency: 1,
      laneConcurrency: { "parallel-lane": 2 },
    });

    let active = 0;
    let peakActive = 0;
    const positions: number[] = [];

    const makeJob = (id: number) =>
      queue.enqueue(
        "parallel-lane",
        async () => {
          active += 1;
          peakActive = Math.max(peakActive, active);
          await delay(30);
          active -= 1;
          return id;
        },
        {
          onQueued: (pos) => positions.push(pos),
        }
      );

    const results = await Promise.all([makeJob(1), makeJob(2), makeJob(3)]);
    expect(results).toEqual([1, 2, 3]);
    expect(peakActive).toBe(2);
    expect(positions).toEqual([1]);
  });

  it("9. gracefully drains in-flight work and rejects new enqueues while draining", async () => {
    const queue = new LaneQueue();

    const running = queue.enqueue("lane-D", async () => {
      await delay(40);
      return "done";
    });

    const drainPromise = queue.drain(500);

    await expect(queue.enqueue("lane-D", async () => "late")).rejects.toMatchObject({
      name: "AppError",
      code: "ACTION_CANCELLED",
    });

    const drainResult = await drainPromise;
    expect(drainResult).toEqual({ drained: true, remaining: 0 });
    await expect(running).resolves.toBe("done");
    expect(queue.stats().draining).toBe(true);
  });
});