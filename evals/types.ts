export interface EvalResult {
  id: string;
  title: string;
  passed: boolean;
  durationMs: number;
  details?: string | undefined;
  error?: string | undefined;
}

export interface EvalCase {
  id: string;
  title: string;
  run: () => Promise<{ passed: boolean; details?: string | undefined }>;
}

export interface EvalSuiteReport {
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  results: EvalResult[];
}
