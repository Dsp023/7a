import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { z } from "zod";
import { AgentLoop } from "../../src/agent/agent-loop.js";
import { GatewayServer } from "../../src/daemon/gateway.js";
import { parseClientFrame, ServerFrame } from "../../src/daemon/protocol.js";
import { LLMProvider, LLMRequest, LLMResponse, LLMStreamChunk } from "../../src/llm/llm.interface.js";
import { MockLLMProvider } from "../../src/llm/mock.provider.js";
import { LaneQueue } from "../../src/queue/lane-queue.js";
import { ConfirmationService } from "../../src/security/confirmation.js";
import { KillSwitch } from "../../src/security/kill-switch.js";
import { PermissionService } from "../../src/security/permissions.js";
import { ToolRegistry } from "../../src/tools/tool-registry.js";
import { AuditLogService } from "../../src/workspace/audit-log.js";
import { QuotaService } from "../../src/workspace/budget.js";
import { TranscriptService } from "../../src/workspace/transcript.js";

const TEST_TOKEN = "phase5-test-token-123456";

function createTestStreamingLLM(chunks: string[], finalText: string): LLMProvider {
  return {
    name: "stream-mock",
    async generateResponse(): Promise<LLMResponse> {
      return {
        type: "final",
        content: finalText,
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    },
    async *generateStream(_req: LLMRequest): AsyncIterable<LLMStreamChunk> {
      for (const text of chunks) {
        yield { type: "delta", text };
      }
      yield {
        type: "done",
        response: {
          type: "final",
          content: finalText,
          provider: "stream-mock",
          model: "mock-v1",
          usage: { inputTokens: 12, outputTokens: 8 },
          cachedInputTokens: 4,
        },
      };
    },
  };
}

async function openAuthedWs(url: string, token = TEST_TOKEN): Promise<{
  ws: WebSocket;
  frames: ServerFrame[];
  waitFor: (predicate: (f: ServerFrame) => boolean, timeoutMs?: number) => Promise<ServerFrame>;
}> {
  const ws = new WebSocket(url);
  const frames: ServerFrame[] = [];
  const waiters: Array<{
    predicate: (f: ServerFrame) => boolean;
    resolve: (f: ServerFrame) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  ws.on("message", (raw) => {
    const frame = JSON.parse(raw.toString("utf-8")) as ServerFrame;
    frames.push(frame);
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i]!;
      if (w.predicate(frame)) {
        clearTimeout(w.timer);
        waiters.splice(i, 1);
        w.resolve(frame);
      }
    }
  });

  const waitFor = (predicate: (f: ServerFrame) => boolean, timeoutMs = 4000) => {
    const existing = frames.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<ServerFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for frame. Seen: ${JSON.stringify(frames)}`));
      }, timeoutMs);
      waiters.push({ predicate, resolve, reject, timer });
    });
  };

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  ws.send(JSON.stringify({ type: "auth", token }));
  await waitFor((f) => f.type === "auth_ok");

  return { ws, frames, waitFor };
}

describe("Phase 5 protocol, loopback HTTP auth, static UI, and session grant flow", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("parses Phase 5 client protocol frames including scoped confirm", () => {
    expect(
      parseClientFrame(
        JSON.stringify({
          type: "confirm",
          confirmationId: "conf_1",
          approved: true,
          scope: "session",
        })
      )
    ).toEqual({
      type: "confirm",
      confirmationId: "conf_1",
      approved: true,
      scope: "session",
    });

    expect(parseClientFrame(JSON.stringify({ type: "sessions_list", requestId: "r1" }))).toEqual({
      type: "sessions_list",
      requestId: "r1",
    });
    expect(parseClientFrame(JSON.stringify({ type: "skills_list", requestId: "r2" }))).toEqual({
      type: "skills_list",
      requestId: "r2",
    });
    expect(
      parseClientFrame(JSON.stringify({ type: "compact", sessionId: "s_main", requestId: "r3" }))
    ).toEqual({
      type: "compact",
      sessionId: "s_main",
      requestId: "r3",
    });
    expect(parseClientFrame(JSON.stringify({ type: "status", requestId: "r4" }))).toEqual({
      type: "status",
      requestId: "r4",
    });
  });

  it("serves static UI strictly on loopback with CSP headers and blocks traversal", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-phase5-ui-"));
    const uiDir = path.join(tmpDir, "ui");
    await fs.mkdir(uiDir, { recursive: true });
    await fs.writeFile(path.join(uiDir, "index.html"), "<!doctype html><title>7A</title>", "utf-8");
    await fs.writeFile(path.join(uiDir, "styles.css"), "body{margin:0}", "utf-8");
    await fs.writeFile(path.join(tmpDir, "secret.txt"), "top-secret", "utf-8");

    const queue = new LaneQueue();
    const transcript = new TranscriptService(path.join(tmpDir, "sessions"));
    const auditlog = new AuditLogService(path.join(tmpDir, "audit.jsonl"));
    const llm = new MockLLMProvider([]);
    const agent = new AgentLoop({ llm, registry: new ToolRegistry(), queue, transcript, auditlog });

    const gateway = new GatewayServer(
      { host: "127.0.0.1", port: 0, authToken: TEST_TOKEN, staticUiDir: uiDir },
      { agent, queue, transcript }
    );
    const addr = await gateway.start();
    cleanups.push(async () => {
      await gateway.stop();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const htmlRes = await fetch(`http://127.0.0.1:${addr.port}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(htmlRes.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await htmlRes.text()).not.toContain(TEST_TOKEN);

    const traversalRes = await fetch(`http://127.0.0.1:${addr.port}/../secret.txt`);
    expect([400, 403, 404]).toContain(traversalRes.status);
    expect(await traversalRes.text()).not.toContain("top-secret");

    const badOriginRes = await fetch(`http://127.0.0.1:${addr.port}/api/status`, {
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        Origin: "https://evil.example",
      },
    });
    expect(badOriginRes.status).toBe(403);
  });

  it("enforces session-token auth on HTTP /api/* inspector endpoints", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-phase5-api-"));
    const queue = new LaneQueue();
    const transcript = new TranscriptService(path.join(tmpDir, "sessions"));
    const auditlog = new AuditLogService(path.join(tmpDir, "audit.jsonl"));
    const quota = new QuotaService(path.join(tmpDir, "usage.jsonl"), {
      dailyMaxTokens: 1000,
      dailyMaxRequests: 20,
      perTurnMaxTokens: 500,
      perTurnMaxSteps: 8,
    });
    await quota.loadToday();

    const agent = new AgentLoop({
      llm: new MockLLMProvider([]),
      registry: new ToolRegistry(),
      queue,
      transcript,
      auditlog,
      quota,
    });

    const gateway = new GatewayServer(
      { host: "127.0.0.1", port: 0, authToken: TEST_TOKEN },
      {
        agent,
        queue,
        transcript,
        quotaProvider: () => ({
          snapshot: quota.getSnapshot(),
          limits: quota.getLimits(),
        }),
        memoryReader: async () => ({
          memoryMd: "# MEMORY\n- Prefers TypeScript",
          soulMd: "# SOUL\nOperator-grade.",
          userMd: "",
          pending: [],
        }),
        planProvider: async () => ({
          goal: "Ship Phase 5",
          steps: [{ index: 0, title: "Write tests", status: "in_progress" }],
          updatedAt: new Date().toISOString(),
        }),
        cronProvider: async () => [{ id: "cron_1", name: "Daily check", schedule: "@every 1h", enabled: true, runCount: 0 }],
        skillsProvider: async () => [{ name: "refactor", description: "Refactor safely", approved: true }],
        sessionsLister: async () => [{ sessionId: "s_main", messageCount: 2, updatedAt: new Date().toISOString() }],
        modelName: "mock/model-v1",
        permissionMode: "standard",
      }
    );
    const addr = await gateway.start();
    cleanups.push(async () => {
      await gateway.stop();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const unauth = await fetch(`http://127.0.0.1:${addr.port}/api/status`);
    expect(unauth.status).toBe(401);

    const wrong = await fetch(`http://127.0.0.1:${addr.port}/api/memory`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(wrong.status).toBe(401);

    const headers = { Authorization: `Bearer ${TEST_TOKEN}` };
    const statusRes = await fetch(`http://127.0.0.1:${addr.port}/api/status`, { headers });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as Record<string, unknown>;
    expect(statusJson.permissionMode).toBe("standard");
    expect(statusJson.quota).toBeDefined();

    const memRes = await fetch(`http://127.0.0.1:${addr.port}/api/memory`, { headers });
    expect(memRes.status).toBe(200);
    expect(await memRes.text()).toContain("Prefers TypeScript");

    const planRes = await fetch(`http://127.0.0.1:${addr.port}/api/plan?sessionId=s_main`, { headers });
    expect(planRes.status).toBe(200);
    expect(await planRes.text()).toContain("Ship Phase 5");

    const cronRes = await fetch(`http://127.0.0.1:${addr.port}/api/cron`, { headers });
    expect(cronRes.status).toBe(200);
    expect(await cronRes.text()).toContain("Daily check");

    const skillsRes = await fetch(`http://127.0.0.1:${addr.port}/api/skills`, { headers });
    expect(skillsRes.status).toBe(200);
    expect(await skillsRes.text()).toContain("refactor");

    const sessionsRes = await fetch(`http://127.0.0.1:${addr.port}/api/sessions`, { headers });
    expect(sessionsRes.status).toBe(200);
    expect(await sessionsRes.text()).toContain("s_main");
  });

  it("streams assistant_delta frames and handles WS status/sessions/skills/compact/session-grant", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-phase5-ws-"));
    const queue = new LaneQueue();
    const transcript = new TranscriptService(path.join(tmpDir, "sessions"));
    const auditlog = new AuditLogService(path.join(tmpDir, "audit.jsonl"));
    const killSwitch = new KillSwitch();
    const confirmation = new ConfirmationService({ timeoutMs: 5_000 });
    const permissions = new PermissionService(confirmation, "standard");

    let runCount = 0;
    const registry = new ToolRegistry();
    registry.register({
      name: "write_note",
      description: "Write a local note",
      schema: z.object({ text: z.string() }),
      permission: "MEDIUM",
      timeoutMs: 2_000,
      idempotent: false,
      async execute(args) {
        runCount += 1;
        return { success: true, count: runCount, text: (args as { text: string }).text };
      },
    });

    const scriptedResponses: LLMResponse[] = [
      {
        type: "tool_calls",
        calls: [{ id: "c1", name: "write_note", arguments: { text: "one" } }],
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      {
        type: "final",
        content: "first done",
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      {
        type: "tool_calls",
        calls: [{ id: "c2", name: "write_note", arguments: { text: "two" } }],
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      {
        type: "final",
        content: "second done",
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    ];

    const streamingLlm = createTestStreamingLLM(["Hello ", "world!"], "Hello world!");
    let useScripted = true;
    const hybridLlm: LLMProvider = {
      name: "hybrid-mock",
      async generateResponse(req) {
        if (useScripted) {
          const next = scriptedResponses.shift();
          if (next) return next;
        }
        return streamingLlm.generateResponse(req);
      },
      async *generateStream(req) {
        if (useScripted) {
          const next = scriptedResponses.shift();
          if (!next) throw new Error("No scripted response left");
          if (next.type === "final" && next.content) {
            yield { type: "delta", text: next.content };
          }
          yield { type: "done", response: next };
          return;
        }
        yield* streamingLlm.generateStream!(req);
      },
    };

    const agent = new AgentLoop({
      llm: hybridLlm,
      registry,
      queue,
      transcript,
      auditlog,
      killSwitch,
      permissions,
    });

    const gateway = new GatewayServer(
      { host: "127.0.0.1", port: 0, authToken: TEST_TOKEN },
      {
        agent,
        killSwitch,
        confirmation,
        registry,
        transcript,
        queue,
        onSessionGrant: (sid, toolName) => permissions.grantSessionTool(sid, toolName),
        sessionsLister: async () => [{ sessionId: "s_eval", messageCount: 4, updatedAt: new Date().toISOString() }],
        skillsProvider: async () => [{ name: "planner", description: "Plan tasks", approved: true }],
        compactor: async (sid) => ({ compacted: true, messageCount: 2, summary: `compacted ${sid}` }),
        modelName: "hybrid/mock",
        permissionMode: "standard",
      }
    );

    const addr = await gateway.start();
    const client = await openAuthedWs(`ws://127.0.0.1:${addr.port}`);
    cleanups.push(async () => {
      client.ws.close();
      await gateway.stop();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    // Turn 1: triggers confirmation -> grant for session
    client.ws.send(JSON.stringify({ type: "message", sessionId: "s_eval", text: "note 1" }));
    const confReq = await client.waitFor((f) => f.type === "confirmation_request");
    if (confReq.type !== "confirmation_request") throw new Error("Expected confirmation_request");
    client.ws.send(
      JSON.stringify({
        type: "confirm",
        confirmationId: confReq.confirmationId,
        approved: true,
        scope: "session",
      })
    );
    const firstFinal = await client.waitFor(
      (f) => f.type === "assistant_final" && f.text === "first done"
    );
    expect(firstFinal.type).toBe("assistant_final");
    expect(permissions.hasSessionGrant("s_eval", "write_note")).toBe(true);

    // Turn 2: same MEDIUM tool should execute without a second confirmation prompt
    const confCountBefore = client.frames.filter((f) => f.type === "confirmation_request").length;
    client.ws.send(JSON.stringify({ type: "message", sessionId: "s_eval", text: "note 2" }));
    await client.waitFor((f) => f.type === "assistant_final" && f.text === "second done");
    const confCountAfter = client.frames.filter((f) => f.type === "confirmation_request").length;
    expect(confCountAfter).toBe(confCountBefore);
    expect(runCount).toBe(2);

    // Turn 3: streaming deltas forwarded
    useScripted = false;
    client.ws.send(JSON.stringify({ type: "message", sessionId: "s_eval", text: "stream me" }));
    await client.waitFor((f) => f.type === "assistant_delta" && f.text === "Hello ");
    await client.waitFor((f) => f.type === "assistant_delta" && f.text === "world!");
    await client.waitFor((f) => f.type === "assistant_final" && f.text === "Hello world!");

    // WS inspection commands
    client.ws.send(JSON.stringify({ type: "status", requestId: "st1" }));
    const statusFrame = await client.waitFor((f) => f.type === "status_result");
    expect(statusFrame.type).toBe("status_result");

    client.ws.send(JSON.stringify({ type: "sessions_list", requestId: "sl1" }));
    const sessionsFrame = await client.waitFor((f) => f.type === "sessions_result");
    expect(sessionsFrame.type).toBe("sessions_result");

    client.ws.send(JSON.stringify({ type: "skills_list", requestId: "sk1" }));
    const skillsFrame = await client.waitFor((f) => f.type === "skills_result");
    expect(skillsFrame.type).toBe("skills_result");

    client.ws.send(JSON.stringify({ type: "compact", sessionId: "s_eval", requestId: "cp1" }));
    const compactFrame = await client.waitFor((f) => f.type === "compact_result");
    expect(compactFrame.type).toBe("compact_result");
  });
});
