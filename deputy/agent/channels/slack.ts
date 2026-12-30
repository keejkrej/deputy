import { defineChannel, POST } from "eve/channels";

import { receiveSlack } from "../lib/slack/inbox";
import { getStore } from "../lib/store";

// Only an event source. A conversational Slack channel would reply to senders and expose approvals.
export default defineChannel({
  routes: [POST("/eve/v1/slack/events", (request) => receiveSlack(request, getStore()))],
});
