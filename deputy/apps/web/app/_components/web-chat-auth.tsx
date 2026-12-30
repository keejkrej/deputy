"use client";

import { ArrowRightIcon, LockKeyholeIcon, LogOutIcon, SmartphoneIcon, UserRoundIcon } from "lucide-react";
import { usePathname, useSearchParams } from "next/navigation";
import { useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { browserDestination, loginDestination } from "@/lib/login-destination";
import { notifySignOut } from "./owner-reads";

export function SignIn({ mode }: { readonly mode: "railway" | "token" | "unavailable" }) {
  const path = usePathname();
  const next = useRef<HTMLInputElement>(null);
  const loginFailed = useSearchParams().get("login") === "failed";
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);

  async function signInWithToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = new FormData(event.currentTarget).get("token");
    setPending(true);
    setError(false);
    try {
      const result = await fetch("/api/auth/sign-in", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
        redirect: "error",
      });
      if (result.ok) {
        window.history.replaceState(window.history.state, "", browserDestination(window.location));
        window.location.reload();
        return;
      }
    } catch {
      // A retry never includes a credential in the URL or in browser storage.
    }
    setPending(false);
    setError(true);
  }

  return (
    <main className="flex min-h-dvh items-center justify-center bg-background px-8 text-foreground">
      <section aria-label="Sign in" className="flex w-full max-w-[22rem] flex-col gap-5">
        <div className="flex flex-col gap-2">
          <LockKeyholeIcon className="mb-1 size-5 text-muted-foreground" aria-hidden="true" />
          <h1 className="text-3xl font-medium tracking-tight">deputy</h1>
          <p className="text-sm leading-6 text-muted-foreground">
            {mode === "railway" ? "Sign in with the Railway account that owns this Deputy." :
              mode === "token" ? "Enter your owner token to open your workspace." : "Owner sign-in is unavailable. Check the service settings."}
          </p>
        </div>
        {mode === "railway" && (
          <form action="/api/auth/sign-in" method="post" onSubmit={() => {
            if (next.current) next.current.value = browserDestination(window.location);
          }}>
            <input name="next" type="hidden" defaultValue={loginDestination(path)} ref={next} />
            <Button className="w-full" type="submit">
              Sign in with Railway
              <ArrowRightIcon aria-hidden="true" />
            </Button>
          </form>
        )}
        {mode === "token" && (
          <form action="/api/auth/sign-in" className="flex flex-col gap-3" method="post" onSubmit={signInWithToken}>
            <input autoComplete="username" name="username" type="hidden" value="owner" />
            <label htmlFor="token" className="text-sm font-medium">Owner token</label>
            <Input autoComplete="current-password" id="token" name="token" type="password" required maxLength={256} />
            <Button className="w-full" disabled={pending} type="submit">{pending ? "Signing in…" : "Sign in"}</Button>
          </form>
        )}
        {(loginFailed || error) && (
          <p className="text-destructive text-sm" role="alert">
            Sign-in failed. Check your {mode === "railway" ? "Railway account" : "owner token"} and try again.
          </p>
        )}
      </section>
    </main>
  );
}

export function AccountControl({ android = false }: { android?: boolean }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);

  const [androidActive, setAndroidActive] = useState(android);

  async function signOut(appOnly: boolean) {
    setPending(true);
    setError(false);
    try {
      const result = await fetch(appOnly ? "/api/phone/revoke" : "/api/auth/sign-out", { method: "POST", redirect: "error" });
      if (result.ok) {
        if (appOnly) {
          setAndroidActive(false);
          setPending(false);
        } else {
          try { notifySignOut(); }
          finally { window.location.replace("/"); }
        }
        return;
      }
    } catch {
      // Keep the user on the current page if logout could not be confirmed.
    }
    setPending(false);
    setError(true);
  }

  return (
    <div className="fixed top-3 left-4 z-30 flex h-8 items-center gap-2">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button aria-label="Owner account menu" className="rounded-full" size="icon-sm" variant="outline">
            <UserRoundIcon aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {androidActive && (
            <DropdownMenuItem className="cursor-pointer justify-between" disabled={pending} onSelect={() => signOut(true)}>
              Sign out of Android<SmartphoneIcon aria-hidden="true" />
            </DropdownMenuItem>
          )}
          <DropdownMenuItem className="cursor-pointer justify-between" disabled={pending} onSelect={() => signOut(false)}>
            {pending ? "Signing out…" : "Sign out"}
            <LogOutIcon aria-hidden="true" />
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {error && <span className="bg-background text-destructive text-sm" role="alert">Sign-out failed. Try again.</span>}
    </div>
  );
}
