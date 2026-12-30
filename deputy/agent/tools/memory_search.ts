import { defineTool } from "eve/tools";
import { z } from "zod";

import { searchMemory } from "../lib/memory";
import { memorySnapshot } from "../lib/memory-snapshot";

export default defineTool({
  description:
    "Search the owner's memory snapshot. Returns matching lines (every word must appear in the line or its path). Use names of repos, machines, tools or people's roles.",
  inputSchema: z.object({ query: z.string().min(1).max(200) }),
  execute({ query }) {
    return { hits: searchMemory(memorySnapshot(), query) };
  },
});
