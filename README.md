# 7A — Local-First Personal AI Agent

**7A** is an autonomous, local-first personal AI agent daemon engineered from scratch in **Node.js** and **strict TypeScript**. Inspired by a childhood Redmi 7A smartphone, it treats LLMs as replaceable brains while enforcing deterministic security, memory integrity, and concurrency in application code:

> *The LLM decides what should happen. The application decides what is actually allowed to happen.*

---

## System Architecture

```text
                CLI (7a chat) · Cron Scheduler · Future Web / TG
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
Workspace Memory          Multi-Provider LLM           Tools & Skills
 • SOUL.md / USER.md      • Claude (Anthropic)         • ToolRegistry (Zod)
 • MEMORY.md (atomic)     • GPT / OpenRouter / Groq    • SKILL.md + skills.lock
 • MEMORY.pending.md      • Gemini & Local Ollama      • sessions_spawn (depth=1)
 • sessions/*.jsonl       • FallbackLLMProvider        • Windows OS & read_file
 • index.sqlite (FTS5+RRF)
```

---

## Terminal-First Setup & Multi-Provider Config (`~/.7a/7a.json`)

7A separates persistent runtime configuration (`~/.7a/7a.json`, mode `0600`) from isolated provider credentials (`~/.7a/credentials.json`, mode `0600`), and supports isolated profiles via `--profile <name>` (`-p <name>`):

```powershell
npm install
npm run build
npm link           # Exposes the global `7a` command in your terminal!
```

### CLI Commands

- **Launch Interactive Setup Wizard:**
  ```powershell
  7a launch                   # Choose Claude/GPT/Gemini/OpenRouter/Groq/Ollama + test live
  7a launch --baseline        # Non-interactive default config creation
  ```
- **Switch Models & Configure Fallback Chains (`provider/model`):**
  ```powershell
  7a models list
  7a models set anthropic/claude-3-7-sonnet-latest
  7a models fallbacks openai/gpt-4o ollama/llama3.2
  ```
- **Configure Sections & Dot-Paths:**
  ```powershell
  7a configure --section model
  7a config set gateway.port 7171
  7a config get
  ```
- **Gateway, Chat & One-Shot Queries:**
  ```powershell
  7a gateway start            # Start 127.0.0.1 WebSocket gateway + cron scheduler
  7a gateway status           # Check gateway connectivity & active model
  7a chat                     # Interactive chat (supports /help, /status, /stop, /exit)
  7a chat -q "What time is it?"   # Run a single one-shot query and exit
  ```
- **Memory, Skills, Sessions, Cron, Logs & Diagnostics:**
  ```powershell
  7a status [--json]          # System health, gateway status, memories & today's spend
  7a doctor                   # Verify config, token, API keys, Ollama, & SQLite FTS5
  7a memory status | search "<q>" | index
  7a skills list | info <name> | approve <name>
  7a sessions list | show <id>
  7a cron list | add <name> "@every 30m" "<prompt>" | remove <id>
  7a logs [--tail 20]
  7a stats [YYYY-MM-DD|all]
  ```

---

## Running the Automated Test Suite

All unit, integration, and security tests run offline with `MockLLMProvider` and mocked HTTP/OS adapters:
```powershell
npm test
```
