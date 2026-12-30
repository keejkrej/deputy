import { localDev } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";
import { ownerSessionSharing } from "../../../../agent/lib/owner-sessions";
import { ownerOnlyAuth } from "../../../../agent/lib/ownerAuth";
import { ownerAuth, ownerCookie } from "../../../../apps/web/lib/owner";

const local = localDev();
const authenticate = ownerOnlyAuth();

export default eveChannel({
  auth: async (request) => {
    if (!await local(request)) return null;
    const headers = new Headers(request.headers);
    if (headers.has("x-unattended")) {
      headers.set("authorization", "Bearer " + process.env.DEPUTY_OWNER_TOKEN);
    } else {
      headers.set("cookie", ownerCookie(ownerAuth()!).split(";")[0]);
      headers.set("origin", process.env.PUBLIC_BASE_URL!);
    }
    const caller = await authenticate(new Request(request.clone(), { headers }));
    return caller && { ...caller, allowToolStubs: true, allowAgentInfo: true };
  },
  sessionAccess: ownerSessionSharing,
});
