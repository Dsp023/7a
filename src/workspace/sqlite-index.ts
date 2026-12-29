import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { MemoryFact } from './memory-file.js';
import type { MemoryIndex } from './memory-store.interface.js';

export interface IndexedSearchResult {
  source: string;
  ref: string;
  text: string;
  importance: number;
  score: number;
  updatedAt?: string | undefined;
}

export function serializeEmbedding(vector: number[]): Buffer {
  const f32 = new Float32Array(vector);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function deserializeEmbedding(buf: Buffer): Float32Array {
  const copy = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(copy);
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }

  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

export class SqliteIndexService implements MemoryIndex {
  private readonly db: Database.Database;

  constructor(private readonly dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY,
        source TEXT NOT NULL,
        ref TEXT NOT NULL,
        text TEXT NOT NULL,
        importance INTEGER DEFAULT 5,
        content_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        embedding BLOB,
        UNIQUE(source, ref)
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        text,
        content='chunks',
        content_rowid='id',
        tokenize='porter unicode61'
      );

      -- Keep chunks_fts synced automatically via SQLite triggers
      CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
        INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
      END;

      CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
        INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
      END;

      CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
        INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
        INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
      END;
    `);

    // Migrate existing index.sqlite files that predate the embedding column
    const cols = this.db.prepare("PRAGMA table_info(chunks)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "embedding")) {
      this.db.exec("ALTER TABLE chunks ADD COLUMN embedding BLOB");
    }
  }

  private hashText(text: string): string {
    return crypto.createHash('sha256').update(text).digest('hex');
  }

  // Upsert a single memory fact into chunks (with optional Float32 vector embedding)
  upsertFact(fact: MemoryFact, source = 'MEMORY.md', embedding?: number[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO chunks (source, ref, text, importance, content_hash, updated_at, embedding)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, ref) DO UPDATE SET
        text = excluded.text,
        importance = excluded.importance,
        content_hash = excluded.content_hash,
        updated_at = excluded.updated_at,
        embedding = COALESCE(excluded.embedding, chunks.embedding)
    `);
    stmt.run(
      source,
      fact.id,
      fact.text,
      fact.importance,
      this.hashText(fact.text),
      new Date().toISOString(),
      embedding ? serializeEmbedding(embedding) : null
    );
  }

  deleteByRef(ref: string, source = 'MEMORY.md'): void {
    this.db
      .prepare('DELETE FROM chunks WHERE source = ? AND ref = ?')
      .run(source, ref);
  }

  // Completely wipe and rebuild derived index from source-of-truth facts
  rebuildFromFacts(facts: MemoryFact[]): void {
    const runTx = this.db.transaction((items: MemoryFact[]) => {
      this.db.prepare('DELETE FROM chunks').run();
      for (const fact of items) {
        this.upsertFact(fact, 'MEMORY.md');
      }
    });
    runTx(facts);
  }

  // Sanitize natural-language query into safe FTS5 terms: "term1" OR "term2"
  private buildSafeFtsQuery(rawQuery: string): string | null {
    const tokens = rawQuery.match(/[a-zA-Z0-9_]+/g);
    if (!tokens || tokens.length === 0) return null;
    return tokens.map((t) => `"${t}"`).join(' OR ');
  }

  search(query: string, limit = 5): IndexedSearchResult[] {
    const ftsQuery = this.buildSafeFtsQuery(query);
    if (!ftsQuery) {
      return [];
    }

    const stmt = this.db.prepare(`
      SELECT
        c.source,
        c.ref,
        c.text,
        c.importance,
        c.updated_at AS updatedAt,
        (-bm25(chunks_fts) * (1.0 + (c.importance / 10.0))) AS score
      FROM chunks_fts
      JOIN chunks c ON c.id = chunks_fts.rowid
      WHERE chunks_fts MATCH ?
      ORDER BY score DESC
      LIMIT ?
    `);

    return stmt.all(ftsQuery, limit) as IndexedSearchResult[];
  }

  /**
   * Hybrid search combining SQLite FTS5 BM25 ranking and cosine vector similarity
   * via Reciprocal Rank Fusion (RRF): score = sum(1 / (60 + rank_i)) * importanceBoost.
   */
  searchHybrid(
    query: string,
    queryEmbedding?: number[],
    limit = 5
  ): IndexedSearchResult[] {
    if (!queryEmbedding || queryEmbedding.length === 0) {
      return this.search(query, limit);
    }

    const candidateLimit = Math.max(limit * 4, 20);
    const ftsResults = this.search(query, candidateLimit);

    const queryVec = new Float32Array(queryEmbedding);
    const rows = this.db
      .prepare(
        "SELECT source, ref, text, importance, updated_at, embedding FROM chunks WHERE embedding IS NOT NULL"
      )
      .all() as Array<{
      source: string;
      ref: string;
      text: string;
      importance: number;
      updated_at: string;
      embedding: Buffer;
    }>;

    const vectorRanked = rows
      .map((row) => ({
        source: row.source,
        ref: row.ref,
        text: row.text,
        importance: row.importance,
        updatedAt: row.updated_at,
        sim: cosineSimilarity(queryVec, deserializeEmbedding(row.embedding)),
      }))
      .filter((r) => r.sim > 0)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, candidateLimit);

    const rrfScores = new Map<
      string,
      {
        source: string;
        ref: string;
        text: string;
        importance: number;
        updatedAt: string | undefined;
        rrf: number;
      }
    >();

    const K = 60;
    ftsResults.forEach((item, idx) => {
      const key = `${item.source}:${item.ref}`;
      const existing = rrfScores.get(key) ?? {
        source: item.source,
        ref: item.ref,
        text: item.text,
        importance: item.importance,
        updatedAt: item.updatedAt,
        rrf: 0,
      };
      if (!existing.updatedAt && item.updatedAt) {
        existing.updatedAt = item.updatedAt;
      }
      existing.rrf += 1 / (K + idx + 1);
      rrfScores.set(key, existing);
    });

    vectorRanked.forEach((item, idx) => {
      const key = `${item.source}:${item.ref}`;
      const existing = rrfScores.get(key) ?? {
        source: item.source,
        ref: item.ref,
        text: item.text,
        importance: item.importance,
        updatedAt: item.updatedAt,
        rrf: 0,
      };
      if (!existing.updatedAt && item.updatedAt) {
        existing.updatedAt = item.updatedAt;
      }
      existing.rrf += 1 / (K + idx + 1);
      rrfScores.set(key, existing);
    });

    return Array.from(rrfScores.values())
      .map((item) => ({
        source: item.source,
        ref: item.ref,
        text: item.text,
        importance: item.importance,
        ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
        score: item.rrf * (1.0 + item.importance / 10.0),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  close(): void {
    this.db.close();
  }
}
