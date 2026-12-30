import snapshotText from "../../memory-snapshot/snapshot.json?raw";

import type { MemorySnapshot } from "./memory";

let cached: MemorySnapshot | undefined;

/** The snapshot embedded at build time by scripts/snapshot-memory.mjs. */
export function memorySnapshot(): MemorySnapshot {
  cached ??= JSON.parse(snapshotText) as MemorySnapshot;
  return cached;
}
