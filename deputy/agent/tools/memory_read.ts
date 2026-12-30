import { defineTool } from "eve/tools";
import { z } from "zod";

import { readMemory } from "../lib/memory";
import { memorySnapshot } from "../lib/memory-snapshot";

export default defineTool({
  description: "Read one memory file by path (from memory_list or memory_search). Long files come in pages; pass nextOffset to continue.",
  inputSchema: z.object({
    path: z.string().min(1),
    offset: z.number().int().min(0).optional(),
  }),
  execute({ path, offset }) {
    return readMemory(memorySnapshot(), path, offset ?? 0);
  },
});
