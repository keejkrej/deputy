import { defineChannel, POST } from "eve/channels";

import { getStore } from "../lib/store";
import { receiveT3Event } from "../lib/t3/event-webhook";

export default defineChannel({
  routes: [
    POST("/eve/v1/t3/events/:label", (request, { params }) =>
      receiveT3Event(request, params.label ?? "", getStore())),
  ],
});
