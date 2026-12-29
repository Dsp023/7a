import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultConfig } from "../../../src/config/config.service.js";
import { CredentialsService } from "../../../src/config/credentials.js";
import { AnthropicAdapter } from "../../../src/llm/adapters/anthropic.adapter.js";
import { GeminiAdapter } from "../../../src/llm/adapters/gemini.adapter.js";
import { OpenAICompatibleAdapter } from "../../../src/llm/adapters/openai-compatible.adapter.js";
import { LLMError, LLMStreamChunk } from "../../../src/llm/llm.interface.js";
import { createConfiguredLLMProvider } from "../../../src/llm/provider.factory.js";
import { Logger } from "../../../src/observability/logger.js";

function sseResponse(events: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(encoder.encode(ev));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function makeLogger() {
  const calls: Array<{ level: string; msg: string; meta?: unknown }> = [];
  const logger: Logger = {
    debug: (msg, meta) => calls.push({ level: "debug", msg, meta }),
    info: (msg, meta) => calls.push({ level: "info", msg, meta }),
    warn: (msg, meta) => calls.push({ level: "warn", msg, meta }),
    error: (msg, meta) => calls.push({ level: "error", msg, meta }),
  };
  return { logger, calls };
}

describe("Phase 2 LLM adapters hardening", () => {
  describe("GeminiAdapter", () => {
    it("sends maxOutputTokens, preserves non-breaking schema metadata, parses finishReason and cachedInputTokens", async () => {
      const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Cached!" }] } }],
            usageMetadata: {
              promptTokenCount: 100,
              candidatesTokenCount: 10,
              cachedContentTokenCount: 80,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const adapter = new GeminiAdapter({ apiKey: "AIzaTest", fetchFn: mockFetch });
      const res = await adapter.generateResponse({
        messages: [{ sessionId: "s1", role: "user", content: "hi" }],
        maxOutputTokens: 256,
        tools: [
          {
            name: "search",
            description: "Search",
            parameters: {
              $schema: "https://json-schema.org/draft/2020-12/schema",
              type: "object",
              additionalProperties: false,
              properties: {
                limit: { type: "number", minimum: 1, maximum: 50, default: 5 },
              },
            },
          },
        ],
      });

      const sent = JSON.parse(mockFetch.mock.calls[0]![1]?.body as string);
      expect(sent.generationConfig).toEqual({ maxOutputTokens: 256 });
      const params = sent.tools[0].functionDeclarations[0].parameters;
      expect(params.$schema).toBeUndefined();
      expect(params.additionalProperties).toBeUndefined();
      expect(params.properties.limit.minimum).toBe(1);
      expect(params.properties.limit.maximum).toBe(50);
      expect(params.properties.limit.default).toBe(5);

      expect(res.provider).toBe("gemini");
      expect(res.model).toBe("gemini-2.5-flash");
      expect(res.finishReason).toBe("STOP");
      expect(res.cachedInputTokens).toBe(80);
      expect(res.usage.cachedInputTokens).toBe(80);
      expect(typeof res.latencyMs).toBe("number");
    });

    it("resolves functionResponse name via pre-pass and classifies 429/context_length/abort without console.error", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const mockFetch = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            new Response("too many tokens in prompt SECRET_XYZ", {
              status: 400,
              headers: { "Content-Type": "text/plain" },
            })
          )
          .mockResolvedValueOnce(
            new Response("quota exceeded", {
              status: 429,
              headers: { "Retry-After": "4" },
            })
          );

        const { logger } = makeLogger();
        const adapter = new GeminiAdapter({
          apiKey: "AIzaTest",
          fetchFn: mockFetch,
          maxRetries: 0,
          logger,
        });

        await expect(
          adapter.generateResponse({
            messages: [
              { sessionId: "s1", role: "tool", toolCallId: "c1", content: '{"ok":true}' },
              {
                sessionId: "s1",
                role: "assistant",
                content: "",
                toolCalls: [{ id: "c1", name: "lookup_weather", arguments: {} }],
              },
            ],
          })
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof LLMError &&
            err.kind === "context_length" &&
            !err.message.includes("SECRET_XYZ")
        );

        const sent = JSON.parse(mockFetch.mock.calls[0]![1]?.body as string);
        expect(sent.contents[0].parts[0].functionResponse.name).toBe("lookup_weather");

        await expect(
          adapter.generateResponse({ messages: [{ sessionId: "s1", role: "user", content: "hi" }] })
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof LLMError && err.kind === "rate_limit" && err.retryAfterMs === 4000
        );

        expect(errorSpy).not.toHaveBeenCalled();

        const controller = new AbortController();
        controller.abort();
        mockFetch.mockRejectedValueOnce(Object.assign(new Error("aborted"), { name: "AbortError" }));
        await expect(
          adapter.generateResponse({
            messages: [{ sessionId: "s1", role: "user", content: "hi" }],
            signal: controller.signal,
          })
        ).rejects.toSatisfy((err: unknown) => err instanceof LLMError && err.kind === "aborted");
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("streams SSE text deltas and returns final response via generateStream", async () => {
      const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
        sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"Hello "}]}}]}\n\n',
          'data: {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"world"}]}}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":4,"cachedContentTokenCount":6}}\n\n',
        ])
      );

      const adapter = new GeminiAdapter({ apiKey: "AIzaTest", fetchFn: mockFetch });
      const chunks: LLMStreamChunk[] = [];
      for await (const ch of adapter.generateStream({
        messages: [{ sessionId: "s1", role: "user", content: "hi" }],
      })) {
        chunks.push(ch);
      }

      expect(String(mockFetch.mock.calls[0]![0])).toContain("streamGenerateContent?alt=sse");
      expect(chunks[0]).toEqual({ type: "delta", text: "Hello " });
      expect(chunks[1]).toEqual({ type: "delta", text: "world" });
      expect(chunks[2]?.type).toBe("done");
      if (chunks[2]?.type === "done") {
        expect(chunks[2].response.content).toBe("Hello world");
        expect(chunks[2].response.provider).toBe("gemini");
        expect(chunks[2].response.finishReason).toBe("STOP");
        expect(chunks[2].response.cachedInputTokens).toBe(6);
      }
    });
  });

  describe("AnthropicAdapter", () => {
    it("attaches cache_control ephemeral on staticSystemPrefix and last tool, parses stop_reason and cache tokens", async () => {
      const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Cached reply" }],
            usage: { input_tokens: 120, output_tokens: 15, cache_read_input_tokens: 90 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const adapter = new AnthropicAdapter({ apiKey: "sk-ant-test", fetchFn: mockFetch });
      const res = await adapter.generateResponse({
        staticSystemPrefix: "STATIC SOUL",
        maxOutputTokens: 512,
        messages: [
          { sessionId: "s1", role: "system", content: "STATIC SOUL\n\nDYNAMIC MEM" },
          { sessionId: "s1", role: "user", content: "hi" },
        ],
        tools: [
          { name: "tool_a", description: "A", parameters: { type: "object", properties: {} } },
          { name: "tool_b", description: "B", parameters: { type: "object", properties: {} } },
        ],
      });

      const sent = JSON.parse(mockFetch.mock.calls[0]![1]?.body as string);
      expect(sent.max_tokens).toBe(512);
      expect(sent.system).toEqual([
        { type: "text", text: "STATIC SOUL", cache_control: { type: "ephemeral" } },
        { type: "text", text: "DYNAMIC MEM" },
      ]);
      expect(sent.tools[0].cache_control).toBeUndefined();
      expect(sent.tools[1].cache_control).toEqual({ type: "ephemeral" });

      expect(res.provider).toBe("anthropic");
      expect(res.finishReason).toBe("end_turn");
      expect(res.cachedInputTokens).toBe(90);
      expect(res.usage.cachedInputTokens).toBe(90);
      expect(typeof res.latencyMs).toBe("number");
    });

    it("streams text deltas and tool_use input_json_delta via generateStream", async () => {
      const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
        sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50,"cache_read_input_tokens":40}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Checking "}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_9","name":"get_time","input":{}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"tz\\":\\"UTC\\"}"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":18}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ])
      );

      const adapter = new AnthropicAdapter({ apiKey: "sk-ant-test", fetchFn: mockFetch });
      const chunks: LLMStreamChunk[] = [];
      for await (const ch of adapter.generateStream({
        messages: [{ sessionId: "s1", role: "user", content: "time?" }],
      })) {
        chunks.push(ch);
      }

      const sent = JSON.parse(mockFetch.mock.calls[0]![1]?.body as string);
      expect(sent.stream).toBe(true);
      expect(chunks[0]).toEqual({ type: "delta", text: "Checking " });
      const done = chunks[chunks.length - 1]!;
      expect(done.type).toBe("done");
      if (done.type === "done") {
        expect(done.response.type).toBe("tool_calls");
        if (done.response.type === "tool_calls") {
          expect(done.response.calls[0]).toEqual({
            id: "toolu_9",
            name: "get_time",
            arguments: { tz: "UTC" },
          });
        }
        expect(done.response.finishReason).toBe("tool_use");
        expect(done.response.usage).toEqual({
          inputTokens: 50,
          outputTokens: 18,
          cachedInputTokens: 40,
        });
      }
    });
  });

  describe("OpenAICompatibleAdapter", () => {
    it("throws LLMError(bad_request) on malformed tool-call JSON instead of silently substituting {}", async () => {
      const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "call_bad",
                      function: { name: "write_file", arguments: "{broken json" },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const adapter = new OpenAICompatibleAdapter({
        providerName: "openai",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4o",
        apiKey: "sk-test",
        fetchFn: mockFetch,
      });

      await expect(
        adapter.generateResponse({ messages: [{ sessionId: "s1", role: "user", content: "go" }] })
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof LLMError &&
          err.kind === "bad_request" &&
          err.message.includes("write_file")
      );
    });

    it("parses finish_reason, cached_tokens, and streams text + chunked tool calls", async () => {
      const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
        sseResponse([
          'data: {"choices":[{"delta":{"content":"Hi "}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c_1","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":12,"prompt_tokens_details":{"cached_tokens":20}}}\n\n',
          "data: [DONE]\n\n",
        ])
      );

      const adapter = new OpenAICompatibleAdapter({
        providerName: "openai",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4o",
        apiKey: "sk-test",
        fetchFn: mockFetch,
      });

      const chunks: LLMStreamChunk[] = [];
      for await (const ch of adapter.generateStream({
        messages: [{ sessionId: "s1", role: "user", content: "read" }],
        maxOutputTokens: 300,
      })) {
        chunks.push(ch);
      }

      const sent = JSON.parse(mockFetch.mock.calls[0]![1]?.body as string);
      expect(sent.stream).toBe(true);
      expect(sent.max_tokens).toBe(300);
      expect(chunks[0]).toEqual({ type: "delta", text: "Hi " });
      const done = chunks[chunks.length - 1]!;
      expect(done.type).toBe("done");
      if (done.type === "done") {
        expect(done.response.type).toBe("tool_calls");
        if (done.response.type === "tool_calls") {
          expect(done.response.calls[0]).toEqual({
            id: "c_1",
            name: "read_file",
            arguments: { path: "a.txt" },
          });
        }
        expect(done.response.provider).toBe("openai");
        expect(done.response.finishReason).toBe("tool_calls");
        expect(done.response.cachedInputTokens).toBe(20);
      }
    });
  });

  describe("createConfiguredLLMProvider", () => {
    let tmpDir: string;

    beforeEach(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-factory-"));
    });

    afterEach(async () => {
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it("collects and logs secondary provider initialization errors instead of silently dropping them", async () => {
      const creds = new CredentialsService(path.join(tmpDir, "credentials.json"));
      await creds.setApiKey("anthropic", "sk-ant-valid");

      const cfg = createDefaultConfig();
      cfg.agent.model.primary = "anthropic/claude-3-7-sonnet-latest";
      cfg.agent.model.fallbacks = ["openai/gpt-4o", "gemini/gemini-2.5-flash"];

      const { logger, calls } = makeLogger();
      const warnings: string[] = [];

      await createConfiguredLLMProvider(cfg, creds, {
        logger,
        onInitWarning: (errs) => warnings.push(...errs),
      });

      expect(warnings).toHaveLength(2);
      expect(warnings.some((w) => w.includes("openai/gpt-4o"))).toBe(true);
      expect(warnings.some((w) => w.includes("gemini/gemini-2.5-flash"))).toBe(true);
      expect(calls.some((c) => c.level === "warn" && c.msg.includes("fallback"))).toBe(true);
    });
  });
});
