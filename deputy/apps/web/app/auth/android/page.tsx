import { ArrowRightIcon, SmartphoneIcon } from "lucide-react";
import { headers } from "next/headers";

import { Button } from "@/components/ui/button";
import { androidConfirmation } from "@/lib/android-login";

export const dynamic = "force-dynamic";
export const metadata = { title: "Sign in · deputy", referrer: "same-origin" } as const;

export default async function AndroidSignIn() {
  const intent = await androidConfirmation(await headers());
  return (
    <main className="flex min-h-dvh items-center justify-center bg-background px-8 text-foreground">
      <section className="flex w-full max-w-[22rem] flex-col gap-5">
        <SmartphoneIcon className="size-5 text-muted-foreground" aria-hidden />
        <h1 className="text-3xl font-medium tracking-tight">deputy</h1>
        {intent ? (
          <>
            <p className="text-sm leading-6 text-muted-foreground">
              Continue if you opened the Deputy Android app. You’ll be able to read your chat, send messages and approve actions.
            </p>
            <form action="/api/phone/authorize" method="post">
              <input name="csrf" type="hidden" value={intent.csrf} />
              <Button className="w-full" type="submit">Continue to Deputy<ArrowRightIcon aria-hidden /></Button>
            </form>
          </>
        ) : (
          <p role="alert" className="text-sm leading-6 text-muted-foreground">
            This sign-in is unavailable. Return to the Android app and sign in again.
          </p>
        )}
      </section>
    </main>
  );
}
