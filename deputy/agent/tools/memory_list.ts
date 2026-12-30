import { defineTool } from "eve/tools";
import { z } from "zod";

import { listMemory } from "../lib/memory";
import { memorySnapshot } from "../lib/memory-snapshot";

export default defineTool({
  description:
    "List files in the owner's memory snapshot (profile/, skills/, devices/<machine>/…, devices/<machine>/repos/<owner>__<repo>.md). Read-only.",
  inputSchema: z.object({
    prefix: z.string().optional().describe("Only paths starting with this, e.g. `devices/desk1/` or `profile/`"),
  }),
  execute({ prefix }) {
    const snapshot = memorySnapshot();
    return { snapshotCommit: snapshot.commit, createdAt: snapshot.createdAt, files: listMemory(snapshot, prefix) };
  },
});
