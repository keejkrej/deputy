import { defineTool } from "eve/tools";
import { z } from "zod";

import { getGoogleStatus } from "../lib/google/status";
import { getStore } from "../lib/store";

export default defineTool({
  description: "Check Google Calendar and Gmail setup, authorizations and sync health. Only the owner can change connections in the signed-in web dashboard at /dashboard#google.",
  inputSchema: z.object({}),
  async execute() {
    const { configured, status, services, expiresAt, refreshExpiresAt, calendar, gmail } = await getGoogleStatus(getStore());
    const sync = (poll: typeof calendar) => ({ lastPolledAt: poll.lastPolledAt, hasError: Boolean(poll.error) });
    return { configured, status, services, expiresAt, refreshExpiresAt, calendar: sync(calendar), gmail: sync(gmail) };
  },
});
