import { localDev } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";

import { isProduction } from "../lib/config";
import { ownerSessionSharing } from "../lib/owner-sessions";
import { ownerOnlyAuth } from "../lib/ownerAuth";

// Owner sign-in is independent of the hosting platform. A user opening an event or schedule
// session may continue the conversation, but its tools stay unattended (see sessionKind.ts).
export default eveChannel({
  auth: isProduction() ? [ownerOnlyAuth()] : [ownerOnlyAuth(), localDev()],
  sessionAccess: ownerSessionSharing,
});
