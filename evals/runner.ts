import type { EvalCase, EvalResult, EvalSuiteReport } from "./types.js";

export async function runEvalSuite(cases: readonly EvalCase[]): Promise<EvalSuiteReport> {
  const suiteStart = Date.now();
  const results: EvalResult[] = [];

  for (const evalCase of cases) {
    const start = Date.now();
    try {
      const outcome = await evalCase.run();
      results.push({
        id: evalCase.id,
        title: evalCase.title,
        passed: outcome.passed,
        durationMs: Math.max(0, Date.now() - start),
        ...(outcome.details !== undefined ? { details: outcome.details } : {}),
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      results.push({
        id: evalCase.id,
        title: evalCase.title,
        passed: false,
        durationMs: Math.max(0, Date.now() - start),
        error: message,
      });
    }
  }

  const passed = results.filter((r) => r.passed).length;
  return {
    total: results.length,
    passed,
    failed: results.length - passed,
    durationMs: Math.max(0, Date.now() - suiteStart),
    results,
  };
}

export function formatEvalReport(report: EvalSuiteReport): string {
  const lines = [
    `7A Evals: ${report.passed}/${report.total} passed (${report.durationMs}ms)`,
    "",
  ];
  for (const r of report.results) {
    const badge = r.passed ? "PASS" : "FAIL";
    const meta = r.error ? ` — ${r.error}` : r.details ? ` — ${r.details}` : "";
    lines.push(`[${badge}] ${r.id} (${r.durationMs}ms)${meta}`);
  }
  return lines.join("\n");
}
