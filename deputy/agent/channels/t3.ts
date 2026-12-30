import { defineChannel, GET } from "eve/channels";

import { isLocalWebDev, ownerSessionBinding } from "../../apps/web/lib/owner";
import { t3CallbackUrl } from "../lib/config";
import { statusPage } from "../lib/html";
import { AccountError, type AccountErrorCode } from "../lib/t3/account-contract";
import { completeHostGrant, isHostGrantState } from "../lib/t3/account-grant";
import { resolveEnvironmentId } from "../lib/t3/client";
import { CallbackError, completeMachineConnect } from "../lib/t3/oauth";
import { getStore } from "../lib/store";

const page = statusPage;

const notices: Partial<Record<AccountErrorCode, string>> = {
  denied: "denied", expired: "expired", offline: "offline", account_changed: "changed", not_found: "changed",
  signed_out: "changed", conflict: "changed", supervision_required: "limited", mode_unavailable: "mode",
  rate_limited: "rate", timeout: "offline",
};

function dashboard(notice: string) {
  return new Response(null, {
    status: 303,
    headers: {
      location: `/dashboard?notice=${notice}#t3`, "cache-control": "no-store", "referrer-policy": "no-referrer",
    },
  });
}

/** Both T3 Connect and manual MCP grants belong to the browser that requested them. */
export default defineChannel({
  routes: [
    GET("/eve/v1/t3/callback", async (request) => {
      const params = new URL(request.url).searchParams;
      const ownerSession = ownerSessionBinding(request.headers);
      if (!ownerSession && !isLocalWebDev(request.headers)) {
        return dashboard("t3-auth-expired");
      }
      if (params.getAll("state").some(isHostGrantState)) {
        try {
          const grant = await completeHostGrant(params, { ownerSession });
          return dashboard(grant.runtimeMode === "full-access" ? "t3-authorized-full" : "t3-authorized");
        } catch (error) {
          const reason = error instanceof AccountError ? notices[error.code] : undefined;
          return dashboard(`t3-auth-${reason ?? "error"}`);
        }
      }
      try {
        const { machine, environmentError } = await completeMachineConnect(params, {
          store: getStore(),
          ownerSession,
          redirectUri: t3CallbackUrl(),
          resolveEnvironmentId,
        });
        const expires = new Date(machine.expiresAt).toUTCString();
        const note = environmentError ? " The environment ID could not be resolved. Check the T3 dashboard." : "";
        return page(200, `Connected ${machine.label}`, `Access: ${machine.accessLevel}. Expires ${expires}. You can close this tab.${note}`);
      } catch (error) {
        if (error instanceof CallbackError) return page(400, "Not connected", error.message);
        return page(502, "Not connected", "The token exchange failed. Try again from the T3 dashboard.");
      }
    }),
  ],
});
