// src/index.ts
import fs from "node:fs/promises";
import { env } from "./config/env.js";
import { bootstrapWorkspace } from "./bootstrap.js";
import { LaneQueue } from "./queue/lane-queue.js";
import { TranscriptService } from "./workspace/transcript.js";
import { AuditLogService } from "./workspace/audit-log.js";
import { ToolRegistry } from "./tools/tool-registry.js";
import { get_current_time } from "./tools/builtins/get-current-time.tool.js";
import { MockLLMProvider } from "./llm/mock.provider.js";
import { AgentLoop } from "./agent/agent-loop.js";
import { GatewayServer } from "./daemon/gateway.js";
import { CliChannel } from "./channels/cli.channel.js";
import { MemoryFileService } from "./workspace/memory-file.js";
import { SqliteIndexService } from "./workspace/sqlite-index.js";

async function main(): Promise<void> {
  const command = process.argv[2];
  const paths = await bootstrapWorkspace();
  const authToken = (await fs.readFile(paths.tokenPath, "utf-8")).trim();
  if (command === "index" && process.argv[3] === "rebuild") {
  const queue = new LaneQueue();
  const memoryFile = new MemoryFileService(paths, queue);
  const sqliteIndex = new SqliteIndexService(paths.sqliteIndexPath);
  const facts = await memoryFile.listFacts();
  sqliteIndex.rebuildFromFacts(facts);
  sqliteIndex.close();
  console.log(`✅ Rebuilt index.sqlite with ${facts.length} facts from MEMORY.md.`);
  return;
}
  if (command === "daemon") {
    const queue = new LaneQueue();
    const transcript = new TranscriptService(paths.sessionsDir);
    const auditlog = new AuditLogService(paths.auditLogPath);
    const registry = new ToolRegistry();
    registry.register(get_current_time);

    // Scripted demo responses until Phase 5 wires up Gemini/Ollama!
    const llm = new MockLLMProvider([
      {
        type: "tool_calls",
        calls: [{ id: "c1", name: "get_current_time", arguments: {} }],
        usage: { inputTokens: 50, outputTokens: 15 },
      },
      {
        type: "final",
        content: "Hello! 7A Gateway is alive and I checked the system clock for you.",
        usage: { inputTokens: 80, outputTokens: 20 },
      },
    ]);

    const agent = new AgentLoop({ llm, registry, queue, transcript, auditlog });
    const gateway = new GatewayServer({ port: env.GATEWAY_PORT, authToken }, { agent });

    const addr = await gateway.start();
    console.log(`🚀 7A Gateway Daemon listening on ws://${addr.host}:${addr.port}`);
    console.log(`📁 Workspace: ${paths.workspaceDir}`);

    process.on("SIGINT", async () => {
      console.log("\nShutting down 7A Gateway...");
      await gateway.stop();
      process.exit(0);
    });
    return;
  }

  if (command === "chat") {
    const cli = new CliChannel({
      wsUrl: `ws://127.0.0.1:${env.GATEWAY_PORT}`,
      authToken,
    });
    await cli.start();
    return;
  }

  console.log("Usage:\n  node dist/index.js daemon\n  node dist/index.js chat");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
