import { defineChannel, GET } from "eve/channels";

import { isLocalWebDev, ownerSessionBinding } from "../../apps/web/lib/owner";
import { completeGoogleConnect } from "../lib/google/oauth";
import { statusPage } from "../lib/html";
import { CallbackError } from "../lib/oauth/common";
import { getStore } from "../lib/store";

/** Google returns via top-level GET. Require the signed-in owner as well as an unused, unexpired state. */
export default defineChannel({
  routes: [
    GET("/eve/v1/google/callback", async (request) => {
      const ownerSession = ownerSessionBinding(request.headers);
      if (!ownerSession && !isLocalWebDev(request.headers)) {
        return statusPage(401, "Sign in first", "Open the Deputy dashboard in this browser, sign in and connect Google again.");
      }
      try {
        await completeGoogleConnect(new URL(request.url).searchParams, { store: getStore(), ownerSession });
        return new Response(null, {
          status: 303,
          headers: { location: "/dashboard#google", "cache-control": "no-store", "referrer-policy": "no-referrer" },
        });
      } catch (error) {
        if (error instanceof CallbackError) return statusPage(400, "Google not connected", error.message);
        return statusPage(502, "Google not connected", "Google authorization failed. Check your OAuth settings and try again.");
      }
    }),
  ],
});
