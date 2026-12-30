import { headers } from "next/headers";
import { textOnlyChat } from "@/lib/chat-attachments";
import { hasOwnerSession, isLocalWebDev } from "@/lib/owner";
import { isPrimarySession } from "../../../../agent/lib/phone";
import { AgentChat } from "./agent-chat";
import { OwnerGate } from "./owner-gate";
import { PrimaryChat } from "./primary-chat";
import { WorkChat } from "./work-chat";

/** Preserve explicit work links and Eve's unsigned loopback development mode. */
export async function AuthenticatedAgentChat({ sessionId }: { readonly sessionId?: string }) {
  const request = await headers();
  const signedIn = hasOwnerSession(request);
  const local = isLocalWebDev(request) && !signedIn;
  const textOnly = textOnlyChat(process.env);
  // Only the signed-in owner's current chat can receive messages. Never
  // claim a session just because its ID appeared in a historical Work link.
  const historical = signedIn && sessionId !== undefined &&
    !await isPrimarySession(sessionId).catch(() => false);
  return (
    <OwnerGate>
      {local
        ? <AgentChat sessionId={sessionId} textOnly={textOnly} />
        : historical ? <WorkChat key={sessionId} sessionId={sessionId} />
        : <PrimaryChat textOnly={textOnly} />}
    </OwnerGate>
  );
}
