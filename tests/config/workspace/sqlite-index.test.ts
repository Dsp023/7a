import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { cosineSimilarity, SqliteIndexService } from "../../../src/workspace/sqlite-index.js";
import type { MemoryFact } from "../../../src/workspace/memory-file.js";
describe('SqliteIndexService', () => {
  let indexService: SqliteIndexService;

  const sampleFacts: MemoryFact[] = [
    {
      id: 'fact-1',
      category: 'preference',
      date: '2026-12-05',
      text: 'User prefers TypeScript',
      source: 'explicit',
      importance: 8,
    },
    {
      id: 'fact-2',
      category: 'profile',
      date: '2026-12-05',
      text: 'User lives in Hyderabad',
      source: 'explicit',
      importance: 6,
    },
    {
      id: 'fact-3',
      category: 'project',
      date: '2026-12-05',
      text: 'Project 7A uses SQLite',
      source: 'explicit',
      importance: 7,
    },
  ];

  beforeEach(() => {
    indexService = new SqliteIndexService(':memory:');
  });

  afterEach(() => {
    indexService.close();
  });

  it('indexes facts via upsertFact and ranks the best BM25 match #1', () => {
    for (const fact of sampleFacts) {
      indexService.upsertFact(fact);
    }

    const results = indexService.search('Which language TypeScript?');

    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.ref).toBe('fact-1');
    expect(results[0]?.text).toBe('User prefers TypeScript');
    expect(results[0]?.score).toBeGreaterThan(0);
  });

  it('sanitizes punctuation and special symbols without crashing FTS5', () => {
    for (const fact of sampleFacts) {
      indexService.upsertFact(fact);
    }

    expect(() =>
      indexService.search("What's my C++ / TypeScript??? preference!")
    ).not.toThrow();

    const results = indexService.search(
      "What's my C++ / TypeScript??? preference!"
    );
    expect(results[0]?.text).toBe('User prefers TypeScript');

    // Pure punctuation query should safely return an empty array
    expect(indexService.search('??? /// !!!')).toEqual([]);
  });

  it('removes deleted facts from FTS5 search results via AFTER DELETE trigger', () => {
    for (const fact of sampleFacts) {
      indexService.upsertFact(fact);
    }

    expect(indexService.search('Hyderabad')).toHaveLength(1);

    indexService.deleteByRef('fact-2');

    expect(indexService.search('Hyderabad')).toEqual([]);
  });

  it('wipes stale records and rebuilds the FTS5 index via rebuildFromFacts', () => {
    // Seed an initial stale fact
    indexService.upsertFact({
      id: 'stale-fact',
      category: 'preference',
      date: '2026-12-05',
      text: 'User uses Python exclusively',
      source: 'explicit',
      importance: 9,
    });
    expect(indexService.search('Python')).toHaveLength(1);

    // Full rebuild with the canonical facts array
    indexService.rebuildFromFacts(sampleFacts);

    // Stale fact must be gone
    expect(indexService.search('Python')).toEqual([]);

    // New facts must be searchable and ranked properly
    const results = indexService.search('SQLite');
    expect(results).toHaveLength(1);
    expect(results[0]?.ref).toBe('fact-3');
    expect(results[0]?.text).toBe('Project 7A uses SQLite');
  });

  it('creates DB directory with 0o700 mode on POSIX and sets busy_timeout = 5000', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), '7a-sqlite-hardening-'));
    const dbDir = path.join(tmpDir, 'private-db');
    const dbPath = path.join(dbDir, 'index.sqlite');
    const svc = new SqliteIndexService(dbPath);
    try {
      expect(svc.getBusyTimeout()).toBe(5000);
      if (process.platform !== 'win32') {
        const stat = await fs.stat(dbDir);
        expect(stat.mode & 0o777).toBe(0o700);
      }
    } finally {
      svc.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('tokenizes Unicode terms safely in FTS5 queries', () => {
    indexService.upsertFact({
      id: 'u-1',
      category: 'preference',
      date: '2026-12-05',
      text: 'Favorite café in München serves naïve crème',
      source: 'explicit',
      importance: 7,
    });

    const results = indexService.search('café München');
    expect(results).toHaveLength(1);
    expect(results[0]?.ref).toBe('u-1');
  });

  it('refuses mismatched embedding dimensions and models instead of truncating', () => {
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0, 0]))).toBe(0);

    indexService.upsertFact(
      sampleFacts[0]!,
      'MEMORY.md',
      [1, 0, 0],
      { embeddingModel: 'model-a' }
    );
    indexService.upsertFact(
      sampleFacts[1]!,
      'NOTES.md',
      [0.9, 0.1, 0],
      { embeddingModel: 'model-b' }
    );

    // Wrong dimension returns no vector hits (no truncation)
    expect(indexService.searchHybrid('zzz_nomatch', [1, 0], 5)).toEqual([]);

    // Matching model returns only model-a fact
    const modelA = indexService.searchHybrid('zzz_nomatch', [1, 0, 0], 5, {
      embeddingModel: 'model-a',
    });
    expect(modelA.map((r) => r.ref)).toEqual(['fact-1']);

    // Source filter restricts results
    const notesOnly = indexService.searchHybrid('zzz_nomatch', [1, 0, 0], 5, {
      source: 'NOTES.md',
    });
    expect(notesOnly.map((r) => r.ref)).toEqual(['fact-2']);
  });

  it('preserves embeddings on rebuildFromFacts when content is unchanged', () => {
    indexService.upsertFact(sampleFacts[0]!, 'MEMORY.md', [1, 0, 0], {
      embeddingModel: 'model-a',
    });
    indexService.upsertFact(
      { ...sampleFacts[1]!, text: 'Old text' },
      'MEMORY.md',
      [0, 1, 0],
      { embeddingModel: 'model-a' }
    );

    indexService.rebuildFromFacts([sampleFacts[0]!, sampleFacts[1]!]);

    const hits = indexService.searchHybrid('zzz_nomatch', [1, 0, 0], 5, {
      embeddingModel: 'model-a',
    });
    expect(hits.map((r) => r.ref)).toEqual(['fact-1']);
    const changedHits = indexService.searchHybrid('zzz_nomatch', [0, 1, 0], 5, {
      embeddingModel: 'model-a',
    });
    expect(changedHits).toEqual([]);
  });

  it('applies recency decay in searchHybrid ranking', () => {
    indexService.upsertFact(sampleFacts[0]!, 'MEMORY.md', [1, 0, 0], {
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    indexService.upsertFact(
      { ...sampleFacts[1]!, importance: sampleFacts[0]!.importance },
      'MEMORY.md',
      [1, 0, 0],
      { updatedAt: '2026-12-30T00:00:00.000Z' }
    );

    const hits = indexService.searchHybrid('zzz_nomatch', [1, 0, 0], 5, {
      nowMs: Date.parse('2026-12-31T00:00:00.000Z'),
      recencyHalfLifeDays: 30,
    });
    expect(hits[0]?.ref).toBe('fact-2');
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  });
});
