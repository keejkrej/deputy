import { onTestFinished, vi } from "vitest";

/** Inspect the actual log sink, including the closed schema and opaque references. */
export function diagnosticRows() {
  const rows: Record<string, unknown>[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((line) => rows.push(JSON.parse(line)));
  onTestFinished(() => { log.mockRestore(); });
  return rows;
}
