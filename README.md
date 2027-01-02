# 7A — Local-First Personal AI Agent

**7A** (`7a-agent` v0.1.1) is a local-first personal AI agent daemon written in **Node.js** (`>=20.12.0`) and **strict TypeScript** (ESM). It keeps LLM providers replaceable while enforcing permissions, concurrency, memory integrity, and token/step limits in application code:

> *The LLM decides what should happen. The application decides what is actually allowed to happen.*

![7A Terminal UI](./assets/7a-tui.jpg)

---

## Architecture

7A separates its core runtime behind TypeScript interfaces (`LLMProvider`, `ToolRegistry`, `MemoryStore`, and `Gateway`), connected through a loopback-only (`127.0.0.1`) WebSocket gateway and a per-session FIFO `LaneQueue`.

```text
    Terminal UI (7a tui / 7a chat) · Web UI (7a ui) · Telegram · Cron
                                   │
                                   ▼
                ┌─────────────────────────────────────┐
                │   GatewayServer (127.0.0.1 WS/HTTP) │
                │   timingSafeEqual token + Host/Orig │
                └──────────────────┬──────────────────┘
                                   │
                    ┌──────────────┴──────────────┐
                    │ (turn)                      │ (stop / confirm bypass)
                    ▼                             ▼
        ┌─────────────────────┐       ┌─────────────────────┐
        │   LaneQueue (FIFO)  │       │ KillSwitch / Confirm│
        │   (session:<id>)    │       │  (Immediate Wake)   │
        └──────────┬──────────┘       └──────────┬──────────┘
                   │                             │
                   └──────────────┬──────────────┘
                                  ▼
              ┌───────────────────────────────────────┐
              │               AgentLoop               │
              │  RepeatDetector · QuotaGuard · Taint  │
              │        Pre-Compaction Flush           │
              └───────────────────┬───────────────────┘
                                  │
       ┌──────────────────────────┼──────────────────────────┐
       ▼                          ▼                          ▼
   MemoryStore               LLMProvider               ToolRegistry
 • SOUL.md / USER.md      • Gemini / Anthropic      • Zod-validated tools
 • MEMORY.md (atomic)     • OpenAI / OpenRouter     • ToolResultEnvelope
 • MEMORY.pending.md      • Groq / Ollama / Mock    • SKILL.md + skills.lock
 • sessions/*.jsonl       • FallbackLLMProvider     • plans.json (persistent)
 • index.sqlite (FTS5+RRF)  (classify, CB, stream,  • Stdio JSON-RPC MCP
                             prompt caching)        • sessions_spawn
```

State is stored per user under `~/.7a/` (or `~/.7a-<profile>` when `--profile <name>` / `-p <name>` is passed), keeping configuration (`~/.7a/7a.json`) separate from credentials and the gateway token (`paths.tokenPath`).

---

## Security & Harness Controls

- **Default `permissionMode: "standard"`**: Risky tool calls require explicit user approval (`[y] once`, `[a] session` scoped session grant, or `[N] deny`). `"trusted"` mode remains configurable via `security.permissionMode`.
- **KillSwitch recovery**: `/stop` (or `^C` / Web UI stop action) bypasses `LaneQueue` to abort an active turn immediately and return the session to a clean state.
- **ToolResultEnvelope sanitization**: Tool outputs are wrapped and sanitized before returning to the model context.
- **Cross-turn untrusted taint boundaries**: Untrusted external content (such as web fetches) taints downstream context across turns so injected instructions cannot silently escalate into privileged writes or actions.
- **RepeatDetector oscillation halts**: Detects repeated identical or oscillating tool-call patterns and halts runaway loops.
- **Token & Turn `QuotaGuard`**: Tracks raw input/output tokens and request counts per provider and day with hard circuit breakers—zero hardcoded currency pricing. Defaults in `7a.json`:
  - `quota.dailyMaxTokens`: `200000`
  - `quota.dailyMaxRequests`: `500`
  - `quota.perTurnMaxTokens`: `50000`
  - `quota.perTurnMaxSteps`: `25`
- **Loopback isolation & auth**: `7a ui` refuses non-loopback `gateway.host` values (must be `127.0.0.1`, `localhost`, or `::1`). Static UI assets use `fs.realpath` containment checks and strict CSP/security headers; HTTP `/api/*` and WebSocket upgrades validate loopback origin/host and authenticate with timing-safe token comparison.
- **Redacted audit log**: Runtime actions are written to `audit.jsonl` via `createRedactedLogger()`.

---

## Interfaces

All interactive surfaces act as thin clients over the Gateway protocol (`src/daemon/protocol.ts`) with no duplicated `AgentLoop` logic.

- **Terminal UI (`7a tui` / `7a chat`)**:
  - Live streaming responses (`assistant_delta` / `assistant_final`), compact tool status lines, inline 3-way approval prompts (`[y] once  [a] session  [N] deny`), and live `QuotaGuard` token/provider telemetry.
  - Slash commands: `/help`, `/status`, `/sessions`, `/skills`, `/compact`, `/stop`, `/exit` (`/quit`).
  - One-shot mode: `7a chat -q "<query>" [-s <session>]`.
- **Local Web UI (`7a ui`)**:
  - Self-contained frontend compiled from `src/ui/` into `dist/ui/` and served by the loopback Gateway (`127.0.0.1:<port>`).
  - Session-token auth (tab-scoped), multi-session sidebar, streaming chat with inline tool-approval controls, live `MEMORY.md` / `SOUL.md` / Plan / Cron inspector, `QuotaGuard` token stats, and XSS-sanitized Markdown and tool-output rendering (`src/ui/sanitize.ts`).
- **Telegram channel**:
  - Long-polling remote control gated by an explicit numeric user-ID allowlist (`channels.telegram.enabled`, `channels.telegram.allowedUserIds`, `channels.telegram.pollTimeoutSec`).

---

## Resilience, Memory & Extensibility

- **`FallbackLLMProvider` (`src/llm/fallback.provider.ts`)**: Multi-provider failover across `gemini`, `anthropic`, `openai`, `openrouter`, `groq`, `ollama`, and `mock` with HTTP error classification, per-provider circuit breakers, SSE streaming, and prompt caching.
- **Hybrid memory (`src/workspace/`)**: Atomic Markdown storage (`MEMORY.md`, `MEMORY.pending.md`, `SOUL.md`, `USER.md`) indexed in SQLite (`index.sqlite`) with FTS5 + Reciprocal Rank Fusion (RRF) hybrid search, plus pre-compaction memory flushes.
- **Persistent plans (`src/tools/builtins/plan.tool.ts`)**: Multi-step plans persisted to `plans.json` in the workspace directory.
- **Skills (`src/skills/`)**: Workspace `SKILL.md` bundles pinned with SHA-256 hashes in `skills.lock`.
- **Zero-new-dependency MCP adapter (`src/mcp/mcp-client.ts`)**: `McpStdioClient` speaks JSON-RPC 2.0 over stdio with timeouts and `AbortSignal` cancellation using Node built-ins only.
- **Cron scheduler (`src/daemon/cron.ts`)**: Scheduled autonomous prompts managed via `7a cron` or the `manage_cron` tool.

---

## CLI Reference

```bash
# Setup & configuration
7a launch [--baseline]                       # Interactive setup wizard (or default config)
7a configure [--section <name>]              # Configure model, gateway, quota, security, telegram
7a config get | set <path> <value>           # Inspect or update ~/.7a/7a.json
7a models list | set <provider/model>        # Manage provider/model refs
7a doctor                                    # Verify config, API keys, Ollama & SQLite health

# Gateway & interfaces
7a gateway [start|status]                    # Start or check the 127.0.0.1 WebSocket daemon
7a chat [-q "<query>"] [-s <session>]        # Interactive TUI chat or one-shot query
7a tui [-s <session>]                        # Interactive TUI console (alias of chat)
7a ui                                        # Start loopback-only Gateway + local Web UI

# Inspection & operations
7a status [--json]                           # Overview of gateway, models, memory, and quota
7a sessions [list|show <id>]                 # Inspect conversation transcripts
7a memory [status|search <q>|index]          # Query or rebuild MEMORY.md + index.sqlite
7a skills [list|info|approve <name>]         # Inspect or SHA-256 pin workspace skills
7a cron [list|add|remove]                    # Manage scheduled autonomous agent prompts
7a telegram [setup|allow <id>|status]        # Control 7A via Telegram
7a logs [--tail <n>]                         # Inspect recent redacted audit.jsonl entries
7a stats [YYYY-MM-DD|all]                    # Show turns, tools, tokens, and requests
```

Global flag: `--profile <name>` (`-p <name>`) isolates state to `~/.7a-<name>`.

### Configuration Keys (`~/.7a/7a.json`)

| Section | Key | Default |
|---|---|---|
| `agent` | `workspace` | `"~/.7a/workspace"` |
| `agent` | `model.primary` | `"gemini/gemini-2.5-flash"` |
| `agent` | `model.fallbacks` | `[]` |
| `agent` | `compactionModel` | unset (optional) |
| `agent` | `maxIterations` | `25` |
| `providers` | `gemini`, `anthropic`, `openai`, `openrouter`, `groq`, `ollama`, `mock` | `mock.enabled: true`, others `false` |
| `gateway` | `host` / `port` | `"127.0.0.1"` / `7171` |
| `quota` | `dailyMaxTokens` / `dailyMaxRequests` | `200000` / `500` |
| `quota` | `perTurnMaxTokens` / `perTurnMaxSteps` | `50000` / `25` |
| `security` | `permissionMode` | `"standard"` (`"standard" \| "trusted"`) |
| `security` | `dryRun` | `false` |
| `security` | `allowedPaths` | `~/.7a/workspace`, Desktop, OneDrive/Desktop, Documents, Downloads |
| `security` | `shellEnvAllowlist` | `[]` |
| `channels` | `telegram.enabled` / `allowedUserIds` / `pollTimeoutSec` | `false` / `[]` / `25` |

---

## Development & Verification

```bash
npm ci
npm run build     # tsc && node scripts/build-ui.mjs (compiles backend + dist/ui/)
npm test          # vitest run (48/48 test files, 234/234 tests)
npm run evals     # vitest run tests/evals/harness.test.ts
```

The test suite runs offline using `MockLLMProvider` and mocked adapters, including 8 deterministic replayable trajectory evals in `evals/trajectories.ts`:

1. `tool-selection`
2. `pre-compaction-memory-flush`
3. `standard-permission-and-session-grant`
4. `cross-turn-untrusted-taint`
5. `repeat-detector-oscillation`
6. `quota-guard-circuit-breakers`
7. `kill-switch-recovery`
8. `fallback-llm-failover`

### Useful npm scripts

| Script | Command |
|---|---|
| `npm run build` | `tsc && node scripts/build-ui.mjs` |
| `npm test` | `vitest run` |
| `npm run evals` | `vitest run tests/evals/harness.test.ts` |
| `npm run daemon` | `node dist/index.js gateway start` |
| `npm run tui` | `node dist/index.js tui` |
| `npm run ui` | `node dist/index.js ui` |
| `npm run doctor` | `node dist/index.js doctor` |
| `npm run stats` | `node dist/index.js stats` |
