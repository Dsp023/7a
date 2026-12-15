# 7A — Local-First Personal AI Agent

**7A** is an autonomous, local-first personal AI agent daemon engineered from scratch in **Node.js** and **strict TypeScript**. Inspired by a childhood Redmi 7A smartphone, it treats the LLM as a replaceable brain while enforcing deterministic security, memory integrity, and concurrency in application code:

> *The LLM decides what should happen. The application decides what is actually allowed to happen.*

---

## System Architecture

```text
                CLI (7a chat) · Future Web / Telegram Adapters
                                   │
                                   ▼
                ┌─────────────────────────────────────┐
                │   Gateway Daemon (127.0.0.1 WS)     │
                │   timingSafeEqual Token + Origin    │
                └──────────────────┬──────────────────┘
                                   │
                    ┌──────────────┴──────────────┐
                    │ (message)                   │ (stop / confirm bypass)
                    ▼                             ▼
        ┌─────────────────────┐       ┌─────────────────────┐
        │   LaneQueue (FIFO)  │       │ KillSwitch / Confirm│
        │   (session:<id>)    │       │  (Immediate Wake)   │
        └──────────┬──────────┘       └──────────┬──────────┘
                   │                             │
                   └──────────────┬──────────────┘
                                  ▼
                    ┌───────────────────────────┐
                    │         AgentLoop         │
                    │  (Pre-Compaction Flush)   │
                    └─────────────┬─────────────┘
                                  │
       ┌──────────────────────────┼──────────────────────────┐
       ▼                          ▼                          ▼
Workspace Memory            LLMProvider                Tools & Skills
 • SOUL.md / USER.md        • GeminiAdapter            • ToolRegistry (Zod)
 • MEMORY.md (atomic)       • MockLLMProvider          • SKILL.md + skills.lock
 • MEMORY.pending.md                                   • sessions_spawn (depth=1)
 • sessions/*.jsonl                                    • Windows OS & read_file
 • index.sqlite (FTS5+RRF)
```

---

## Key Engineering Features

- **Hardened Loopback Gateway (`127.0.0.1`):** WebSocket daemon secured with `~/.7a/gateway.token` (`0600`), `crypto.timingSafeEqual`, 5-second auth timeout, and HTTP `upgrade` `Origin` verification against Cross-Site WebSocket Hijacking (CSWSH).
- **Per-Session FIFO `LaneQueue`:** Serializes turns per session and shared writes via `"workspace:memory"` with error isolation and queue-depth backpressure (`429 QUEUE_FULL`).
- **Provider-Independent `LLMProvider`:** Cleanly swaps between `GeminiAdapter` (REST API with Zod-to-JSON-Schema sanitization and 30s `AbortSignal` timeout) and `MockLLMProvider` for zero-cost deterministic tests.
- **Markdown Source of Truth + Derived SQLite Index:** Durable facts live in human-readable `MEMORY.md` written atomically (`tmp` → `fh.sync()` → `rename`). `index.sqlite` (`better-sqlite3` FTS5 BM25 + Float32 Vector Reciprocal Rank Fusion) can be wiped and rebuilt anytime via `index rebuild`.
- **Security Boundaries:** Recursive `redactSecrets()`, `RepeatDetector` (halts at 3 identical calls), `KillSwitch`, `BudgetService` (`usage.jsonl`), 60s deferred WebSocket `ConfirmationService`, `PermissionService` with untrusted-content Memory-Write Guard (`<untrusted_content>` + `MEMORY.pending.md`), zero-shell Windows app/URL launchers, and canonical `path.resolve` traversal guards.
- **Declarative Skills (`SKILL.md`), Pre-Compaction Flush & Sub-Agents:** SHA-256 hash-pinned skills (`skills.lock`) with demand paging and shrinking `allowedTools`; turn-aligned pre-compaction fact extraction above 70% context capacity; and depth-1, concurrency-capped `sessions_spawn` child sub-agents with taint propagation.

---

## Setup & Environment

1. Install dependencies:
   ```powershell
   npm install
   ```
2. Configure `.env` from `.env.example`:
   ```env
   NODE_ENV=development
   GATEWAY_PORT=7171
   WORKSPACE_DIR=~/.7a/workspace

   LLM_PROVIDER=gemini
   LLM_API_KEY=your_gemini_api_key
   LLM_MODEL=gemini-2.5-flash

   MONTHLY_BUDGET_INR=
   DRY_RUN=false
   ```
3. Build TypeScript:
   ```powershell
   npm run build
   ```

---

## Running 7A Locally

- **Start the Gateway Daemon (Terminal 1):**
  ```powershell
  npm run daemon
  ```
- **Connect the Interactive CLI Chat (Terminal 2):**
  ```powershell
  npm run chat
  ```
- **Rebuild SQLite Search Index from `MEMORY.md`:**
  ```powershell
  npm run rebuild
  ```
- **View Today's Token & Activity Metrics (`usage.jsonl` + `audit.jsonl`):**
  ```powershell
  npm run stats
  ```

---

## Running the Automated Test Suite

All unit, integration, and security tests run offline with `MockLLMProvider` and mocked launchers:
```powershell
npm test
```
