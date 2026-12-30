import { headers } from "next/headers";
import type { ReactNode } from "react";

import { sha256 } from "../../../../agent/lib/crypto";
import { hasAndroidSession } from "../../../../agent/lib/phone";
import { isLocalWebDev, ownerAuth, ownerSessionBinding } from "@/lib/owner";
import { OwnerReads } from "./owner-reads";
import { AccountControl, SignIn } from "./web-chat-auth";

export async function OwnerGate({ children }: { readonly children: ReactNode }) {
  const requestHeaders = await headers();
  if (requestHeaders.get("authorization")?.startsWith("Bearer dpm1_")) return <SignIn mode="unavailable" />;
  if (isLocalWebDev(requestHeaders)) return <OwnerReads>{children}</OwnerReads>;
  const session = ownerSessionBinding(requestHeaders);
  if (!session) return <SignIn mode={ownerAuth()?.mode ?? "unavailable"} />;
  // Remount even on a soft refresh after a session change. Keep the cookie
  // and its OAuth binding on the server.
  return (
    <OwnerReads key={sha256("owner-reads:" + session)}>
      {children}
      <AccountControl android={await hasAndroidSession().catch(() => false)} />
    </OwnerReads>
  );
}
