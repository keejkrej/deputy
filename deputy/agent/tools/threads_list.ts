import { defineTool } from "eve/tools";
import { z } from "zod";

import { destination } from "../lib/t3/action-input";
import { readForChat } from "../lib/t3/read-tools";

export default defineTool({
  description: "List T3 threads on a machine (all projects unless projectId is given), newest first.",
  inputSchema: z.strictObject({
    ...destination,
    projectId: z.string().optional(),
    statuses: z.array(z.string()).optional().describe("e.g. running, idle, waiting"),
    titleContains: z.string().optional(),
    settled: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  async execute({ machine, environmentId, projectId, statuses, titleContains, settled, limit }, ctx) {
    const response = await readForChat(ctx.session, machine, "t3_thread_list", {
      ...(environmentId ? { environmentId } : {}),
      ...(projectId ? { projectId } : { allProjects: true }),
      ...(statuses ? { statuses } : {}),
      ...(titleContains ? { titleContains } : {}),
      ...(settled === undefined ? {} : { settled }),
      limit: limit ?? 20,
    });
    return response.isError ? response : response.result;
  },
});
