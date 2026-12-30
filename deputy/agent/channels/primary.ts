import { defineChannel, POST } from "eve/channels";

import { openPrimaryChat } from "../lib/primary-chat";

export default defineChannel({
  routes: [
    POST("/eve/v1/chat/primary", (request, { from }) =>
      openPrimaryChat(request, async (address, auth) => {
        // create() waits for the winner of concurrent address claims. It
        // neither sends a message nor starts a turn on the owner's behalf.
        const { session } = await from(address).create({ auth });
        return session.id;
      })),
  ],
});
