import { afterEach, describe, expect, it } from "vitest";
import { McpStdioClient } from "../../src/mcp/mcp-client.js";
import { ToolRegistry } from "../../src/tools/tool-registry.js";

const FAKE_MCP_SERVER_SCRIPT = `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2024-11-05", serverInfo: { name: "fake-mcp", version: "1.0.0" }, capabilities: { tools: {} } }
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "echo",
            description: "Echo text back",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
              additionalProperties: false
            }
          },
          {
            name: "env_check",
            description: "Return leaked secret env status",
            inputSchema: { type: "object", properties: {} }
          },
          {
            name: "slow_op",
            description: "Sleeps before replying",
            inputSchema: {
              type: "object",
              properties: { delayMs: { type: "number" } },
              required: ["delayMs"]
            }
          }
        ]
      }
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    const name = msg.params.name;
    const args = msg.params.arguments || {};
    if (name === "echo") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: "ECHO:" + args.text }] }
      }) + "\\n");
    } else if (name === "env_check") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: process.env.SECRET_TEST_KEY ? "LEAKED" : "SCRUBBED" }] }
      }) + "\\n");
    } else if (name === "slow_op") {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "DONE" }] }
        }) + "\\n");
      }, args.delayMs);
    }
  }
});
`;

describe("McpStdioClient (zero-dependency JSON-RPC 2.0 adapter)", () => {
  const clients: McpStdioClient[] = [];

  afterEach(async () => {
    delete process.env.SECRET_TEST_KEY;
    while (clients.length > 0) {
      await clients.pop()!.close();
    }
  });

  it("connects over stdio, registers tools with source='mcp', MEDIUM floor, untrusted flag, and Zod validation", async () => {
    process.env.SECRET_TEST_KEY = "super-secret-value";
    const client = new McpStdioClient({
      name: "fake",
      command: process.execPath,
      args: ["-e", FAKE_MCP_SERVER_SCRIPT],
      timeoutMs: 10_000,
    });
    clients.push(client);

    await client.connect();
    const registry = new ToolRegistry();
    const registered = await client.registerTools(registry);

    expect(registered).toContain("fake__echo");
    const echoTool = registry.get("fake__echo")!;
    expect(echoTool.source).toBe("mcp");
    expect(echoTool.permission).toBe("MEDIUM");
    expect(echoTool.returnUntrustedContent).toBe(true);

    const out = await echoTool.execute({ text: "hello" });
    expect(out).toMatchObject({ content: [{ type: "text", text: "ECHO:hello" }] });

    // Strict schema rejects missing required or unexpected fields
    expect(() => echoTool.schema.parse({})).toThrow();
    expect(() => echoTool.schema.parse({ text: "ok", extra: 123 })).toThrow();

    // Secret environment variables are scrubbed from child MCP process
    const envTool = registry.get("fake__env_check")!;
    const envOut = await envTool.execute({});
    expect(envOut).toMatchObject({ content: [{ type: "text", text: "SCRUBBED" }] });
  });

  it("enforces timeout and AbortSignal cancellation on tools/call", async () => {
    const client = new McpStdioClient({
      name: "slowfake",
      command: process.execPath,
      args: ["-e", FAKE_MCP_SERVER_SCRIPT],
      connectTimeoutMs: 10_000,
      timeoutMs: 250,
    });
    clients.push(client);

    await client.connect();
    await expect(client.callTool("slow_op", { delayMs: 2_000 })).rejects.toThrow(/timeout|aborted/i);

    const controller = new AbortController();
    const pending = client.callTool("slow_op", { delayMs: 2_000 }, controller.signal);
    setTimeout(() => controller.abort(new Error("USER_ABORT")), 40);
    await expect(pending).rejects.toThrow(/abort/i);
  });
});
