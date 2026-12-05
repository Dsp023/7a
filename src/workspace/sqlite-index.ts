import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { MemoryFact } from './memory-file.js';

export interface IndexedSearchResult {
  source: string;
  ref: string;
  text: string;
  importance: number;
  score: number;
}

export class SqliteIndexService {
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
  }

  private hashText(text: string): string {
    return crypto.createHash('sha256').update(text).digest('hex');
  }

  // Upsert a single memory fact into chunks
  upsertFact(fact: MemoryFact, source = 'MEMORY.md'): void {
    const stmt = this.db.prepare(`
      INSERT INTO chunks (source, ref, text, importance, content_hash, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, ref) DO UPDATE SET
        text = excluded.text,
        importance = excluded.importance,
        content_hash = excluded.content_hash,
        updated_at = excluded.updated_at
    `);
    stmt.run(
      source,
      fact.id,
      fact.text,
      fact.importance,
      this.hashText(fact.text),
      new Date().toISOString()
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
        (-bm25(chunks_fts) * (1.0 + (c.importance / 10.0))) AS score
      FROM chunks_fts
      JOIN chunks c ON c.id = chunks_fts.rowid
      WHERE chunks_fts MATCH ?
      ORDER BY score DESC
      LIMIT ?
    `);

    return stmt.all(ftsQuery, limit) as IndexedSearchResult[];
  }

  close(): void {
    this.db.close();
  }
}
