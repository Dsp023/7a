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

export interface UpsertFactOptions {
  embeddingModel?: string | undefined;
  updatedAt?: string | undefined;
}

export interface SearchHybridOptions {
  source?: string | undefined;
  embeddingModel?: string | undefined;
  recencyHalfLifeDays?: number | undefined;
  nowMs?: number | undefined;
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
  if (a.length === 0 || b.length === 0 || a.length !== b.length) {
    return 0;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }

  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

interface ExistingChunkSnapshot {
  source: string;
  ref: string;
  content_hash: string;
  updated_at: string;
  embedding: Buffer | null;
  embedding_model: string | null;
  embedding_dim: number | null;
}

export class SqliteIndexService implements MemoryIndex {
  private readonly db: Database.Database;

  constructor(private readonly dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.initSchema();
  }

  getBusyTimeout(): number {
    return Number(this.db.pragma('busy_timeout', { simple: true }));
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
        embedding_model TEXT,
        embedding_dim INTEGER,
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

    // Migrate existing index.sqlite files that predate embedding metadata columns
    const cols = this.db.prepare('PRAGMA table_info(chunks)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'embedding')) {
      this.db.exec('ALTER TABLE chunks ADD COLUMN embedding BLOB');
    }
    if (!cols.some((c) => c.name === 'embedding_model')) {
      this.db.exec('ALTER TABLE chunks ADD COLUMN embedding_model TEXT');
    }
    if (!cols.some((c) => c.name === 'embedding_dim')) {
      this.db.exec('ALTER TABLE chunks ADD COLUMN embedding_dim INTEGER');
    }
  }

  private hashText(text: string): string {
    return crypto.createHash('sha256').update(text).digest('hex');
  }

  // Upsert a single memory fact into chunks (with optional Float32 vector embedding)
  upsertFact(
    fact: MemoryFact,
    source = 'MEMORY.md',
    embedding?: number[],
    options?: UpsertFactOptions
  ): void {
    const contentHash = this.hashText(fact.text);
    const updatedAt = options?.updatedAt ?? new Date().toISOString();
    const hasEmbedding = embedding !== undefined && embedding.length > 0;
    const embeddingBuf = hasEmbedding ? serializeEmbedding(embedding) : null;
    const embeddingModel = hasEmbedding ? (options?.embeddingModel ?? null) : null;
    const embeddingDim = hasEmbedding ? embedding.length : null;

    const stmt = this.db.prepare(`
      INSERT INTO chunks (source, ref, text, importance, content_hash, updated_at, embedding, embedding_model, embedding_dim)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, ref) DO UPDATE SET
        text = excluded.text,
        importance = excluded.importance,
        content_hash = excluded.content_hash,
        updated_at = excluded.updated_at,
        embedding = CASE
          WHEN excluded.embedding IS NOT NULL THEN excluded.embedding
          WHEN chunks.content_hash = excluded.content_hash THEN chunks.embedding
          ELSE NULL
        END,
        embedding_model = CASE
          WHEN excluded.embedding IS NOT NULL THEN excluded.embedding_model
          WHEN chunks.content_hash = excluded.content_hash THEN chunks.embedding_model
          ELSE NULL
        END,
        embedding_dim = CASE
          WHEN excluded.embedding IS NOT NULL THEN excluded.embedding_dim
          WHEN chunks.content_hash = excluded.content_hash THEN chunks.embedding_dim
          ELSE NULL
        END
    `);
    stmt.run(
      source,
      fact.id,
      fact.text,
      fact.importance,
      contentHash,
      updatedAt,
      embeddingBuf,
      embeddingModel,
      embeddingDim
    );
  }

  deleteByRef(ref: string, source = 'MEMORY.md'): void {
    this.db
      .prepare('DELETE FROM chunks WHERE source = ? AND ref = ?')
      .run(source, ref);
  }

  // Wipe and rebuild derived index from source-of-truth facts, preserving embeddings when content_hash matches
  rebuildFromFacts(facts: MemoryFact[]): void {
    const runTx = this.db.transaction((items: MemoryFact[]) => {
      const existingRows = this.db
        .prepare(
          "SELECT source, ref, content_hash, updated_at, embedding, embedding_model, embedding_dim FROM chunks WHERE source = 'MEMORY.md'"
        )
        .all() as ExistingChunkSnapshot[];

      const priorByRef = new Map<string, ExistingChunkSnapshot>();
      for (const row of existingRows) {
        priorByRef.set(row.ref, row);
      }

      this.db.prepare('DELETE FROM chunks').run();

      const insertStmt = this.db.prepare(`
        INSERT INTO chunks (source, ref, text, importance, content_hash, updated_at, embedding, embedding_model, embedding_dim)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const fact of items) {
        const contentHash = this.hashText(fact.text);
        const prior = priorByRef.get(fact.id);
        const preserveEmbedding = prior !== undefined && prior.content_hash === contentHash && prior.embedding !== null;
        insertStmt.run(
          'MEMORY.md',
          fact.id,
          fact.text,
          fact.importance,
          contentHash,
          preserveEmbedding ? prior.updated_at : new Date().toISOString(),
          preserveEmbedding ? prior.embedding : null,
          preserveEmbedding ? prior.embedding_model : null,
          preserveEmbedding ? prior.embedding_dim : null
        );
      }
    });
    runTx(facts);
  }

  // Sanitize natural-language query into safe Unicode FTS5 terms: "term1" OR "term2"
  private buildSafeFtsQuery(rawQuery: string): string | null {
    const tokens = rawQuery.match(/[\p{L}\p{N}_]+/gu);
    if (!tokens || tokens.length === 0) return null;
    return tokens.map((t) => `"${t}"`).join(' OR ');
  }

  search(query: string, limit = 5, source?: string): IndexedSearchResult[] {
    const ftsQuery = this.buildSafeFtsQuery(query);
    if (!ftsQuery) {
      return [];
    }

    if (source !== undefined) {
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
        WHERE chunks_fts MATCH ? AND c.source = ?
        ORDER BY score DESC
        LIMIT ?
      `);
      return stmt.all(ftsQuery, source, limit) as IndexedSearchResult[];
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
   * via Reciprocal Rank Fusion (RRF): score = sum(1 / (60 + rank_i)) * importanceBoost * recencyDecay.
   */
  searchHybrid(
    query: string,
    queryEmbedding?: number[],
    limit = 5,
    options?: SearchHybridOptions
  ): IndexedSearchResult[] {
    if (!queryEmbedding || queryEmbedding.length === 0) {
      return this.search(query, limit, options?.source);
    }

    const candidateLimit = Math.max(limit * 4, 20);
    const ftsResults = this.search(query, candidateLimit, options?.source);

    const queryVec = new Float32Array(queryEmbedding);
    const sqlClauses = ['embedding IS NOT NULL'];
    const sqlParams: Array<string | number> = [];
    if (options?.source !== undefined) {
      sqlClauses.push('source = ?');
      sqlParams.push(options.source);
    }
    if (options?.embeddingModel !== undefined) {
      sqlClauses.push('embedding_model = ?');
      sqlParams.push(options.embeddingModel);
    }

    const rows = this.db
      .prepare(
        `SELECT source, ref, text, importance, updated_at, embedding, embedding_model, embedding_dim FROM chunks WHERE ${sqlClauses.join(' AND ')}`
      )
      .all(...sqlParams) as Array<{
      source: string;
      ref: string;
      text: string;
      importance: number;
      updated_at: string;
      embedding: Buffer;
      embedding_model: string | null;
      embedding_dim: number | null;
    }>;

    const vectorRanked = rows
      .filter((row) => row.embedding_dim === null || row.embedding_dim === queryVec.length)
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

    const halfLifeDays = options?.recencyHalfLifeDays ?? 30;
    const nowMs = options?.nowMs ?? Date.now();

    return Array.from(rrfScores.values())
      .map((item) => {
        let recencyMultiplier = 1;
        if (item.updatedAt) {
          const updatedMs = Date.parse(item.updatedAt);
          if (Number.isFinite(updatedMs)) {
            const ageDays = Math.max(0, (nowMs - updatedMs) / 86_400_000);
            recencyMultiplier = 0.5 + 0.5 * Math.pow(0.5, ageDays / halfLifeDays);
          }
        }
        return {
          source: item.source,
          ref: item.ref,
          text: item.text,
          importance: item.importance,
          ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
          score: item.rrf * (1.0 + item.importance / 10.0) * recencyMultiplier,
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  close(): void {
    this.db.close();
  }
}
