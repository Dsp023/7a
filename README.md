# 7A — Local-First Personal AI Agent

**7A** is an autonomous, local-first personal AI agent daemon engineered from scratch in **Node.js** and **strict TypeScript**. Inspired by a childhood Redmi 7A smartphone—and designed with **OpenClaw** and **Hermes Agent** terminal ergonomics—it treats LLMs as replaceable brains while enforcing deterministic security, memory integrity, and concurrency in application code:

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
Workspace Memory          Multi-Provider LLM           Tools & Skills
 • SOUL.md / USER.md      • Claude (Anthropic)         • ToolRegistry (Zod)
 • MEMORY.md (atomic)     • GPT / OpenRouter / Groq    • SKILL.md + skills.lock
 • MEMORY.pending.md      • Gemini & Local Ollama      • sessions_spawn (depth=1)
 • sessions/*.jsonl       • FallbackLLMProvider        • Windows OS & read_file
 • index.sqlite (FTS5+RRF)
```

---

## Terminal-First Setup & Multi-Provider Config (`~/.7a/7a.json`)

Instead of relying purely on editing `.env`, 7A separates persistent runtime configuration (`~/.7a/7a.json`, mode `0600`) from isolated provider credentials (`~/.7a/credentials.json`, mode `0600`):

```powershell
npm install
npm run build
npm link           # Exposes the global `7a` command in your terminal!
```

### Interactive Setup & Management Commands

- **Interactive Onboarding Wizard:**
  ```powershell
  7a onboard                  # Choose Claude/GPT/Gemini/OpenRouter/Groq/Ollama + test live
  7a onboard --baseline       # Non-interactive default config creation
  ```
- **Switch Models & Configure Fallback Chains (`provider/model`):**
  ```powershell
  7a models list
  7a models set anthropic/claude-3-7-sonnet-latest
  7a models fallbacks openai/gpt-4o ollama/llama3.2
  ```
- **Section & Dot-Path Config Editing:**
  ```powershell
  7a configure --section model
  7a config set gateway.port 7171
  7a config get
  ```
- **System Diagnostics:**
  ```powershell
  7a doctor                   # Verifies config, token, API keys, Ollama, & SQLite FTS5
  ```

---

## Running 7A Locally

- **Start the Gateway Daemon (Terminal 1):**
  ```powershell
  7a daemon
  ```
- **Connect the Interactive CLI Chat (Terminal 2):**
  ```powershell
  7a chat
  ```
- **Rebuild SQLite Search Index from `MEMORY.md`:**
  ```powershell
  7a index rebuild
  ```
- **View Token & Activity Metrics (`usage.jsonl` + `audit.jsonl`):**
  ```powershell
  7a stats
  ```

---

## Running the Automated Test Suite

All unit, integration, and security tests run offline with `MockLLMProvider` and mocked HTTP/OS adapters:
```powershell
npm test
```
