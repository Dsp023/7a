import { describe, it, expect } from "vitest";
import { redactSecrets } from "../../../src/security/redact.js";

describe("redactSecrets", () => {
  it("redacts sensitive keys case-insensitively while preserving safe fields", () => {
    const input = {
      apiKey: "123",
      Authorization: "SecretHeader",
      anthropic_api_key: "sk-ant-123",
      gemini_api_key: "AIza-123",
      private_key: "pem-data",
      client_secret: "oauth-secret",
      "x-api-key": "header-secret",
      bot_token: "bot-secret",
      auth_token: "auth-secret",
      refresh_token: "refresh-secret",
      dsn: "https://user:pass@sentry.io/123",
      user: {
        password: "abc",
        name: "Nakka",
      },
    };
    const result = redactSecrets(input);
    expect(result).toEqual({
      apiKey: "[REDACTED]",
      Authorization: "[REDACTED]",
      anthropic_api_key: "[REDACTED]",
      gemini_api_key: "[REDACTED]",
      private_key: "[REDACTED]",
      client_secret: "[REDACTED]",
      "x-api-key": "[REDACTED]",
      bot_token: "[REDACTED]",
      auth_token: "[REDACTED]",
      refresh_token: "[REDACTED]",
      dsn: "[REDACTED]",
      user: {
        password: "[REDACTED]",
        name: "Nakka",
      },
    });
  });

  it("masks inline secret tokens inside strings", () => {
    const rawLog = "failed with key AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz";
    const bearerLog = "Header: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature123";
    const awsLog = "aws key AKIAIOSFODNN7EXAMPLE leaked";
    const slackLog = "slack xoxb-1234567890-abcdefghi";
    const oauthLog = "google ya29.a0AfH6SMB_example_token_value";
    const urlCredLog = "postgres://admin:supersecret@db.internal:5432/app";
    const pemLog =
      "cert -----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY----- end";

    expect(redactSecrets(rawLog)).toBe("failed with key [REDACTED]");
    expect(redactSecrets(bearerLog)).toBe("Header: Bearer [REDACTED]");
    expect(redactSecrets(awsLog)).toBe("aws key [REDACTED] leaked");
    expect(redactSecrets(slackLog)).toBe("slack [REDACTED]");
    expect(redactSecrets(oauthLog)).toBe("google [REDACTED]");
    expect(redactSecrets(urlCredLog)).toBe("postgres://admin:[REDACTED]@db.internal:5432/app");
    expect(redactSecrets(pemLog)).toBe("cert [REDACTED] end");
  });

  it("does not mutate the original input object", () => {
    const original = {
      token: "secret",
      nested: {
        secret: "hidden",
      },
    };
    const result = redactSecrets(original);
    expect(result).toEqual({
      token: "[REDACTED]",
      nested: {
        secret: "[REDACTED]",
      },
    });
    expect(original.token).toBe("secret");
    expect(original.nested.secret).toBe("hidden");
  });

  it("handles circular references and error instances safely", () => {
    const circular: Record<string, unknown> = { name: "server-config" };
    circular.self = circular;
    const redactedCircular = redactSecrets(circular) as Record<string, unknown>;
    expect(redactedCircular.name).toBe("server-config");
    expect(redactedCircular.self).toBe("[Circular]");

    const err = new Error("Bad AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz");
    const redactedError = redactSecrets(err);
    expect(redactedError).toEqual({
      name: "Error",
      message: "Bad [REDACTED]",
    });
  });
});
