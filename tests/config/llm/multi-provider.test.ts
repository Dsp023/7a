import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createDefaultConfig } from "../../../src/config/config.service.js";
import { CredentialsService } from "../../../src/config/credentials.js";
import { AnthropicAdapter } from "../../../src/llm/adapters/anthropic.adapter.js";
import { OpenAICompatibleAdapter } from "../../../src/llm/adapters/openai-compatible.adapter.js";
import { FallbackLLMProvider } from "../../../src/llm/fallback.provider.js";
import { MockLLMProvider } from "../../../src/llm/mock.provider.js";
import { createConfiguredLLMProvider } from "../../../src/llm/provider.factory.js";

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Multi-Provider Adapters (Claude, GPT/OpenRouter/Ollama) & Fallback", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-multi-llm-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("AnthropicAdapter translates system prompt, tool_use, and merges consecutive tool_results", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonRes({
        content: [{ type: "tool_use", id: "toolu_1", name: "get_time", input: {} }],
        usage: { input_tokens: 50, output_tokens: 20 },
      })
    );

    const claude = new AnthropicAdapter({
      apiKey: "sk-ant-test123",
      model: "claude-3-7-sonnet-latest",
      fetchFn: mockFetch,
    });

    const res = await claude.generateResponse({
      messages: [
        { sessionId: "s1", role: "system", content: "You are 7A." },
        { sessionId: "s1", role: "user", content: "Time?" },
        {
          sessionId: "s1",
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "t1", name: "a", arguments: {} },
            { id: "t2", name: "b", arguments: {} },
          ],
        },
        { sessionId: "s1", role: "tool", toolCallId: "t1", content: "res1" },
        { sessionId: "s1", role: "tool", toolCallId: "t2", content: "res2" },
      ],
      tools: [
        {
          name: "get_time",
          description: "Time",
          parameters: z.toJSONSchema(z.object({})),
        },
      ],
    });

    expect(res.type).toBe("tool_calls");
    if (res.type === "tool_calls") {
      expect(res.calls[0]).toEqual({ id: "toolu_1", name: "get_time", arguments: {} });
    }

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(String(url)).toContain("/v1/messages");
    expect((init?.headers as Record<string, string>)["x-api-key"]).toBe("sk-ant-test123");

    const sent = JSON.parse(init?.body as string);
    expect(sent.system).toEqual([
      { type: "text", text: "You are 7A.", cache_control: { type: "ephemeral" } },
    ]);
    // Both consecutive tool_results merged into one role:"user" turn
    expect(sent.messages[2].role).toBe("user");
    expect(sent.messages[2].content).toHaveLength(2);
  });

  it("OpenAICompatibleAdapter handles GPT/Ollama chat completions & tool_calls", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonRes({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_openai_1",
                  function: { name: "open_app", arguments: '{"app":"chrome"}' },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 30, completion_tokens: 12 },
      })
    );

    const gpt = new OpenAICompatibleAdapter({
      providerName: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o",
      apiKey: "sk-openai-123",
      fetchFn: mockFetch,
    });

    const res = await gpt.generateResponse({
      messages: [{ sessionId: "s1", role: "user", content: "Open Chrome" }],
    });

    expect(res).toMatchObject({
      type: "tool_calls",
      content: "",
      calls: [{ id: "call_openai_1", name: "open_app", arguments: { app: "chrome" } }],
      usage: { inputTokens: 30, outputTokens: 12 },
      provider: "openai",
      model: "gpt-4o",
    });
    expect(typeof res.latencyMs).toBe("number");
  });

  it("FallbackLLMProvider fails over automatically from primary to secondary provider", async () => {
    const failingPrimary = new MockLLMProvider([]); // Empty script -> throws immediately
    const healthyFallback = new MockLLMProvider([
      {
        type: "final",
        content: "Served by Ollama fallback!",
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    ]);

    const router = new FallbackLLMProvider([
      { ref: "anthropic/claude-3-7-sonnet-latest", provider: failingPrimary },
      { ref: "ollama/llama3.2", provider: healthyFallback },
    ]);

    const res = await router.generateResponse({
      messages: [{ sessionId: "s1", role: "user", content: "Hi" }],
    });

    expect(res.content).toBe("Served by Ollama fallback!");
    expect(router.lastUsedRef).toBe("ollama/llama3.2");
  });

  it("createConfiguredLLMProvider builds primary + fallback chain from 7a.json + credentials", async () => {
    const creds = new CredentialsService(path.join(tmpDir, "credentials.json"));
    await creds.setApiKey("anthropic", "sk-ant-vault");

    const cfg = createDefaultConfig();
    cfg.agent.model.primary = "anthropic/claude-3-7-sonnet-latest";
    cfg.agent.model.fallbacks = ["ollama/llama3.2"];

    const provider = await createConfiguredLLMProvider(cfg, creds);
    expect(provider).toBeInstanceOf(FallbackLLMProvider);
  });
});
