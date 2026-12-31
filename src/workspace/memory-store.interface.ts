import type { AddFactInput, MemoryFact } from "./memory-file.js";
import type { IndexedSearchResult } from "./sqlite-index.js";

export interface MemoryStore {
  loadSoul(maxChars?: number): Promise<string>;
  loadUser(maxChars?: number): Promise<string>;
  listFacts(): Promise<MemoryFact[]>;
  listPending(): Promise<MemoryFact[]>;
  addFact(input: AddFactInput): Promise<MemoryFact>;
  appendPending(inputs: AddFactInput[]): Promise<MemoryFact[]>;
  approvePending(id: string): Promise<MemoryFact | null>;
  rejectPending(id: string): Promise<boolean>;
  forgetFact(id: string): Promise<boolean>;
}

export interface MemoryIndex {
  upsertFact(fact: MemoryFact, source?: string, embedding?: number[]): void;
  deleteByRef(ref: string, source?: string): void;
  rebuildFromFacts(facts: MemoryFact[]): void;
  search(query: string, limit?: number): IndexedSearchResult[];
  searchHybrid(
    query: string,
    queryEmbedding?: number[],
    limit?: number
  ): IndexedSearchResult[];
  close(): void;
}
