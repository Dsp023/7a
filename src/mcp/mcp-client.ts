import { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import readline from "node:readline";
import { z } from "zod";
import { buildSafeSubprocessEnv } from "../tools/computer/shell.tool.js";
import { IToolRegistry } from "../tools/tool-registry.js";
import { Tool, ToolExecutionContext } from "../tools/tool.interface.js";

export interface McpClientOptions {
  readonly name: string;
  readonly command: string;
  readonly args?: string[] | undefined;
  readonly envAllowlist?: string[] | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly timeoutMs?: number | undefined;
  readonly connectTimeoutMs?: number | undefined;
}

export interface McpToolDescriptor {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema?: Record<string, unknown> | undefined;
}

interface JsonRpcError {
  code?: number;
  message?: string;
  data?: unknown;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: JsonRpcError;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  cleanup: () => void;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MCP_PROTOCOL_VERSION = "2024-11-05";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildFieldSchema(node: unknown): z.ZodType {
  if (!isRecord(node)) {
    return z.unknown();
  }
  const type = node.type;
  switch (type) {
    case "string":
      return z.string();
    case "number":
      return z.number();
    case "integer":
      return z.number().int();
    case "boolean":
      return z.boolean();
    case "array":
      return z.array(buildFieldSchema(node.items));
    case "object":
      return buildZodSchemaFromJsonSchema(node);
    default:
      return z.unknown();
  }
}

export function buildZodSchemaFromJsonSchema(
  schema?: Record<string, unknown>
): z.ZodType {
  if (!schema || schema.type !== "object") {
    return z.record(z.string(), z.unknown());
  }

  const rawProps = isRecord(schema.properties) ? schema.properties : {};
  const required = new Set<string>(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : []
  );

  const shape: Record<string, z.ZodType> = {};
  for (const [key, propSchema] of Object.entries(rawProps)) {
    const fieldSchema = buildFieldSchema(propSchema);
    shape[key] = required.has(key) ? fieldSchema : fieldSchema.optional();
  }

  const objectSchema = z.object(shape);
  if (schema.additionalProperties === false) {
    return objectSchema.strict();
  }
  return objectSchema.passthrough();
}

/**
 * Zero-dependency stdio JSON-RPC 2.0 client adapter for MCP servers.
 * Enforces scrubbed subprocess environments, strict Zod input validation,
 * per-call timeouts, AbortSignal cancellation, and untrusted-content tagging.
 */
export class McpStdioClient {
  private readonly name: string;
  private readonly command: string;
  private readonly args: string[];
  private readonly envAllowlist: string[];
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly timeoutMs: number;
  private readonly connectTimeoutMs: number;

  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingRequest>();

  constructor(options: McpClientOptions) {
    this.name = options.name;
    this.command = options.command;
    this.args = options.args ?? [];
    this.envAllowlist = options.envAllowlist ?? [];
    this.env = options.env;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? this.timeoutMs;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.child) {
      return;
    }
    this.closed = false;

    const child = spawn(this.command, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildSafeSubprocessEnv(this.envAllowlist, this.env),
    });
    this.child = child;

    // Drain stderr so chatty servers cannot block the pipe buffer.
    child.stderr.resume();

    const rl = readline.createInterface({ input: child.stdout });
    this.rl = rl;

    rl.on("line", (line) => this.handleLine(line));
    child.on("error", (err) => {
      this.rejectAllPending(
        new Error(`MCP server '${this.name}' process error: ${err.message}`)
      );
    });
    child.on("exit", (code, exitSignal) => {
      const reason = `MCP server '${this.name}' exited (code=${code ?? "null"}, signal=${exitSignal ?? "none"})`;
      this.rejectAllPending(new Error(reason));
      this.child = null;
    });

    await this.sendRequest(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        clientInfo: { name: "7a-agent", version: "0.1.1" },
        capabilities: {},
      },
      signal,
      `MCP request 'initialize'`,
      this.connectTimeoutMs
    );

    this.sendNotification("notifications/initialized", {});
  }

  async listTools(signal?: AbortSignal): Promise<McpToolDescriptor[]> {
    const result = await this.sendRequest("tools/list", {}, signal);
    if (!isRecord(result) || !Array.isArray(result.tools)) {
      return [];
    }

    const descriptors: McpToolDescriptor[] = [];
    for (const item of result.tools) {
      if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim()) {
        continue;
      }
      descriptors.push({
        name: item.name,
        ...(typeof item.description === "string"
          ? { description: item.description }
          : {}),
        ...(isRecord(item.inputSchema) ? { inputSchema: item.inputSchema } : {}),
      });
    }
    return descriptors;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    return this.sendRequest(
      "tools/call",
      { name, arguments: args },
      signal,
      `MCP call '${name}'`
    );
  }

  async registerTools(registry: IToolRegistry): Promise<string[]> {
    const descriptors = await this.listTools();
    const registered: string[] = [];

    for (const descriptor of descriptors) {
      const toolName = `${this.name}__${descriptor.name}`;
      const schema = buildZodSchemaFromJsonSchema(descriptor.inputSchema);
      const tool: Tool = {
        name: toolName,
        description: descriptor.description ?? `MCP tool '${descriptor.name}' from '${this.name}'.`,
        schema,
        permission: "MEDIUM",
        source: "mcp",
        returnUntrustedContent: true,
        idempotent: false,
        timeoutMs: this.timeoutMs,
        execute: async (rawArgs: unknown, context?: ToolExecutionContext): Promise<unknown> => {
          const parsed = schema.parse(rawArgs);
          const safeArgs = isRecord(parsed) ? parsed : {};
          return this.callTool(descriptor.name, safeArgs, context?.signal);
        },
      };
      registry.register(tool, { override: true });
      registered.push(toolName);
    }

    return registered;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.rejectAllPending(new Error(`MCP client '${this.name}' closed`));

    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }

    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.killed) {
      return;
    }

    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
        resolve();
      }, 500);
      killTimer.unref();

      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });

      child.kill("SIGTERM");
    });
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    let message: JsonRpcResponse;
    try {
      message = JSON.parse(trimmed) as JsonRpcResponse;
    } catch {
      return;
    }

    if (typeof message.id !== "number") {
      return;
    }

    const entry = this.pending.get(message.id);
    if (!entry) {
      return;
    }

    this.pending.delete(message.id);
    entry.cleanup();

    if (message.error) {
      const detail = message.error.message ?? "Unknown JSON-RPC error";
      entry.reject(new Error(`MCP error (${message.error.code ?? -32000}): ${detail}`));
      return;
    }

    entry.resolve(message.result);
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (!this.child || this.closed || !this.child.stdin.writable) {
      return;
    }
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
    this.child.stdin.write(payload);
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    label = `MCP request '${method}'`,
    timeoutMs = this.timeoutMs
  ): Promise<unknown> {
    if (!this.child || this.closed) {
      return Promise.reject(new Error(`${label} failed: MCP client is not connected`));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`${label} aborted`));
    }

    const id = this.nextId++;
    const child = this.child;

    return new Promise<unknown>((resolve, reject) => {
      const onAbort = (): void => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanup();
        reject(new Error(`${label} aborted`));
      };

      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanup();
        reject(new Error(`${label} timeout after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();

      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };

      this.pending.set(id, { resolve, reject, cleanup });
      signal?.addEventListener("abort", onAbort, { once: true });

      const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      child.stdin.write(payload, (err) => {
        if (!err) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanup();
        reject(new Error(`${label} write failed: ${err.message}`));
      });
    });
  }

  private rejectAllPending(error: Error): void {
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of entries) {
      entry.cleanup();
      entry.reject(error);
    }
  }
}
