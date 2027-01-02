import type { AddFactInput, MemoryFact } from "./memory-file.js";
import type {
  IndexedSearchResult,
  SearchHybridOptions,
  UpsertFactOptions,
} from "./sqlite-index.js";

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
  upsertFact(
    fact: MemoryFact,
    source?: string,
    embedding?: number[],
    options?: UpsertFactOptions
  ): void;
  deleteByRef(ref: string, source?: string): void;
  rebuildFromFacts(facts: MemoryFact[]): void;
  search(query: string, limit?: number, source?: string): IndexedSearchResult[];
  searchHybrid(
    query: string,
    queryEmbedding?: number[],
    limit?: number,
    options?: SearchHybridOptions
  ): IndexedSearchResult[];
  close(): void;
}
