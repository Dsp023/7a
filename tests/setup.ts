/**
 * Test isolation setup: prevent ambient host secrets from leaking into unit tests
 * or appearing in Vitest assertion diffs.
 */
const SECRET_ENV_VARS = [
  "GEMINI_API_KEY",
  "LLM_API_KEY",
  "GOOGLE_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "TELEGRAM_BOT_TOKEN",
  "FIRECRAWL_API_KEY",
  "FIRECRAWL_KEY",
];

for (const key of SECRET_ENV_VARS) {
  delete process.env[key];
}
