import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SqliteIndexService } from "../../../src/workspace/sqlite-index.js";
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
});
