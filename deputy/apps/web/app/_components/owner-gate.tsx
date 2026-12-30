import { headers } from "next/headers";
import type { ReactNode } from "react";

import { hasAndroidSession } from "../../../../agent/lib/phone";
import { hasOwnerSession, isLocalWebDev, ownerAuth } from "@/lib/owner";
import { AccountControl, SignIn } from "./web-chat-auth";

export async function OwnerGate({ children }: { readonly children: ReactNode }) {
  const requestHeaders = await headers();
  if (requestHeaders.get("authorization")?.startsWith("Bearer dpm1_")) return <SignIn mode="unavailable" />;
  if (isLocalWebDev(requestHeaders)) return <>{children}</>;
  if (!hasOwnerSession(requestHeaders)) return <SignIn mode={ownerAuth()?.mode ?? "unavailable"} />;
  return (
    <>
      {children}
      <AccountControl android={await hasAndroidSession().catch(() => false)} />
    </>
  );
}
