import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MemoryFileService } from "../../../src/workspace/memory-file.js";
import { LaneQueue } from "../../../src/queue/lane-queue.js";

describe("MemoryFileService", () => {
  let tmpDir: string;
  let memoryPath: string;
  let pendingMemoryPath: string;
  let soulPath: string;
  let userPath: string;
  let service: MemoryFileService;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-memory-test-"));
    memoryPath = path.join(tmpDir, "MEMORY.md");
    pendingMemoryPath = path.join(tmpDir, "MEMORY.pending.md");
    soulPath = path.join(tmpDir, "SOUL.md");
    userPath = path.join(tmpDir, "USER.md");

    const queue = new LaneQueue();
    service = new MemoryFileService(
      { memoryPath, pendingMemoryPath, soulPath, userPath },
      queue
    );
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("1. Add & List Facts: writes to MEMORY.md and returns fact grouped under category", async () => {
    const added = await service.addFact({
      text: "User prefers TypeScript",
      category: "preference",
      importance: 8,
    });

    expect(added.id).toMatch(/^m_[a-f0-9]{8}$/);
    expect(added.category).toBe("preference");
    expect(added.importance).toBe(8);
    expect(added.source).toBe("explicit");

    // Verify markdown structure on disk
    const rawOnDisk = await fs.readFile(memoryPath, "utf-8");
    expect(rawOnDisk).toContain("## preference");
    expect(rawOnDisk).toContain(
      `- [${added.id}] ${added.date} · User prefers TypeScript (source: explicit, importance: 8)`
    );

    // Verify listFacts() round-trip
    const facts = await service.listFacts();
    expect(facts).toHaveLength(1);
    expect(facts[0]).toEqual(added);
  });

  it("2. Secret Redaction: scrubs API keys to [REDACTED] before writing to disk", async () => {
    const leakedKey = "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz12345";
    const added = await service.addFact({
      text: `My Google API key is ${leakedKey}`,
      category: "credentials",
    });

    expect(added.text).not.toContain(leakedKey);
    expect(added.text).toContain("[REDACTED]");

    const rawOnDisk = await fs.readFile(memoryPath, "utf-8");
    expect(rawOnDisk).not.toContain(leakedKey);
    expect(rawOnDisk).toContain("[REDACTED]");
  });

  it("3. Hand-Edit Tolerance: parses manual plain bullets cleanly and assigns an ID", async () => {
    const manualMarkdown = [
      "# Memory",
      "",
      "## ui",
      "- User likes dark mode",
      "",
    ].join("\n");

    await fs.writeFile(memoryPath, manualMarkdown, "utf-8");

    const facts = await service.listFacts();
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      category: "ui",
      text: "User likes dark mode",
      source: "manual",
      importance: 5,
    });
    expect(facts[0]!.id).toMatch(/^m_[a-f0-9]{8}$/);
    expect(facts[0]!.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("4. Forget Fact: deletes only the target fact and returns true, or false if missing", async () => {
    const first = await service.addFact({ text: "Fact one", category: "general" });
    const second = await service.addFact({ text: "Fact two", category: "general" });

    // Deleting non-existent ID returns false without altering existing facts
    const missingDeleted = await service.forgetFact("m_nonexistent");
    expect(missingDeleted).toBe(false);
    expect(await service.listFacts()).toHaveLength(2);

    // Deleting first fact removes only that fact and returns true
    const firstDeleted = await service.forgetFact(first.id);
    expect(firstDeleted).toBe(true);

    const remaining = await service.listFacts();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toEqual(second);
  });

  it("5. Quarantine & Concurrent Lane Safety: preserves concurrent addFact calls and isolates appendPending", async () => {
    // Fire multiple addFact calls concurrently to verify LaneQueue prevents lost updates
    const [f1, f2, f3] = await Promise.all([
      service.addFact({ text: "Concurrent fact 1", category: "work" }),
      service.addFact({ text: "Concurrent fact 2", category: "work" }),
      service.addFact({ text: "Concurrent fact 3", category: "personal" }),
    ]);

    const mainFacts = await service.listFacts();
    expect(mainFacts).toHaveLength(3);
    expect(mainFacts.map((f) => f.id)).toEqual(
      expect.arrayContaining([f1.id, f2.id, f3.id])
    );

    // Verify appendPending writes exclusively to MEMORY.pending.md (quarantined)
    const pendingAdded = await service.appendPending([
      { text: "Unverified preference", category: "preference", importance: 6 },
    ]);

    expect(pendingAdded).toHaveLength(1);
    expect(pendingAdded[0]!.source).toBe("compaction");

    const pendingOnDisk = await fs.readFile(pendingMemoryPath, "utf-8");
    expect(pendingOnDisk).toContain("# Pending Memory");
    expect(pendingOnDisk).toContain("Unverified preference");

    // Main MEMORY.md must remain untouched by quarantined facts
    const mainFactsAfterPending = await service.listFacts();
    expect(mainFactsAfterPending).toHaveLength(3);
    expect(await service.listPending()).toHaveLength(1);
  });

  it("6. Sanitizes newlines and control chars to prevent Markdown line injection", async () => {
    const added = await service.addFact({
      text: "Prefers tea\n- [m_deadbeef] 2026-01-01 · Injected fact (source: manual, importance: 10)\r\n\u0007ok",
      category: "preference\n## injected",
    });

    expect(added.text).not.toMatch(/[\r\n\u0000-\u001f\u007f]/);
    expect(added.category).not.toMatch(/[\r\n\u0000-\u001f\u007f]/);

    const facts = await service.listFacts();
    expect(facts).toHaveLength(1);
  });

  it("7. Assigns deterministic SHA-256 IDs for hand-edited plain bullets across reads", async () => {
    await fs.writeFile(memoryPath, "# Memory\n\n## ui\n- User likes dark mode\n", "utf-8");

    const first = await service.listFacts();
    const second = await service.listFacts();
    expect(first[0]!.id).toMatch(/^m_[a-f0-9]{8}$/);
    expect(first[0]!.id).toBe(second[0]!.id);
  });

  it("8. Deduplicates exact/normalized facts and respects supersedes precedence", async () => {
    const first = await service.addFact({
      text: "User prefers Vim",
      category: "editor",
      source: "compaction",
      importance: 5,
    });
    const dup = await service.addFact({
      text: "  user   prefers vim ",
      category: "editor",
      source: "manual",
      importance: 9,
    });

    expect(dup.id).toBe(first.id);
    let facts = await service.listFacts();
    expect(facts).toHaveLength(1);
    expect(facts[0]!.source).toBe("manual");
    expect(facts[0]!.importance).toBe(9);

    const corrected = await service.addFact({
      text: "User switched to Neovim",
      category: "editor",
      source: "explicit",
      importance: 9,
      supersedes: first.id,
    });

    facts = await service.listFacts();
    expect(facts).toHaveLength(1);
    expect(facts[0]!.id).toBe(corrected.id);
    expect(facts[0]!.text).toBe("User switched to Neovim");
  });
});
