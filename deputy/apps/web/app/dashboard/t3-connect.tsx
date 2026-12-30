"use client";

import { ExternalLink, Monitor } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  isT3VerificationUrl, T3_CONNECT_ENDPOINT, t3RequestTimeoutMs,
  type T3ConnectRequest, type T3ConnectResponse, type T3ConnectStatus, type T3RuntimeMode,
} from "@/lib/t3-connect-api";
import { accessFailure, remainingTime, signOutWarning, type Pending } from "./t3-connect-state";
import { T3Hosts } from "./t3-hosts";

type Failure = Extract<T3ConnectResponse, { ok: false }>;
type Success = Extract<T3ConnectResponse, { ok: true }>;
export type T3Action = T3ConnectRequest["action"];
export type T3Operation = (request: T3ConnectRequest) => Promise<Success | undefined>;
const unconfirmed = "Deputy couldn’t confirm the launch. Check T3 for the thread before retrying. This tab keeps only the last 16 pending request IDs for up to 30 minutes. A later retry can create another thread.";
const signOutUnknown = "Deputy couldn’t confirm whether you signed out. Reload to check your connection and review any remaining access in your T3 account and on your devices.";

function useT3Account() {
  const [status, setStatus] = useState<T3ConnectStatus>();
  const [error, setError] = useState<Failure>();
  const [busy, setBusy] = useState<T3Action>();
  const flight = useRef<AbortController | null>(null);
  const cancelled = useRef(false);

  const run: T3Operation = useCallback(async (body: T3ConnectRequest) => {
    // Cancel can interrupt polling. A late poll must never replace a newer response.
    if (flight.current && body.action !== "cancel") return;
    if (body.action === "cancel") cancelled.current = true;
    if (body.action === "start") cancelled.current = false;
    flight.current?.abort();
    const controller = new AbortController();
    flight.current = controller;
    setBusy(body.action);
    setError(undefined);
    const timer = window.setTimeout(() => controller.abort(), t3RequestTimeoutMs(body.action));
    try {
      const response = await fetch(T3_CONNECT_ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin", redirect: "error", cache: "no-store",
        body: JSON.stringify(body), signal: controller.signal,
      });
      const result: T3ConnectResponse = await response.json();
      if (flight.current !== controller) return;
      if (result.ok) {
        setStatus(result.status);
        return result;
      }
      if (body.action === "signOut" && (result.code === "unavailable" || result.code === "timeout")) {
        setStatus(undefined);
        setError({ ...result, error: signOutUnknown });
        return;
      }
      if (result.code === "forbidden" || result.code === "account_changed") setStatus(undefined);
      if (result.code === "signed_out" || (result.code === "expired" && !("hostId" in body)) ||
          (result.code === "denied" && body.action === "poll")) {
        setStatus({ state: "signedOut" });
      }
      if ("hostId" in body) {
        setStatus((current) => current?.state === "signedIn" && current.accountId === body.accountId
          ? accessFailure(current, body.hostId, result.code) : current);
      }
      setError(body.action === "dispatch" && ["timeout", "uncertain", "unavailable"].includes(result.code)
        ? { ...result, error: unconfirmed }
        : result);
    } catch {
      if (flight.current !== controller) return;
      if (body.action === "signOut") {
        setStatus(undefined);
        setError({ ok: false, code: "network", error: signOutUnknown });
        return;
      }
      setError({
        ok: false, code: "network",
        error: body.action === "dispatch"
          ? unconfirmed
          : "Couldn’t reach T3 Connect. Check your connection and try again.",
      });
    } finally {
      window.clearTimeout(timer);
      if (flight.current === controller) {
        flight.current = null;
        setBusy(undefined);
      }
    }
  }, []);

  useEffect(() => {
    void run({ action: "status" });
    return () => {
      flight.current?.abort();
      flight.current = null;
    };
  }, [run]);

  useEffect(() => {
    if (busy || cancelled.current || status?.state !== "pending" || !remainingTime(status.expiresAt, Date.now()) ||
        !isT3VerificationUrl(status.verificationUrl)) return;
    const wait = Math.max(5, status.pollAfterSeconds, error?.retryAfterSeconds ?? 0);
    const timer = window.setTimeout(() => {
      if (remainingTime(status.expiresAt, Date.now())) void run({ action: "poll" });
    }, wait * 1000);
    return () => window.clearTimeout(timer);
  }, [status, busy, error, run]);

  return { status, error, busy, run };
}

function Verification({ pending, busy, run }: { pending: Pending; busy?: T3Action; run: T3Operation }) {
  const [left, setLeft] = useState(() => remainingTime(pending.expiresAt, Date.now()));
  useEffect(() => {
    const timer = window.setInterval(() => {
      const remaining = remainingTime(pending.expiresAt, Date.now());
      setLeft(remaining);
      if (!remaining) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [pending.expiresAt]);

  const valid = isT3VerificationUrl(pending.verificationUrl);
  return (
    <div className="space-y-3">
      {left && valid ? (
        <>
          <p role="status">Open T3 in a new tab and enter this code. Approve only the sign-in you started here.</p>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <code className="select-all rounded-md bg-muted px-3 py-1 text-xl tracking-widest">{pending.userCode}</code>
            <span className="text-sm text-foreground/70">
              Waiting for T3. Expires in <span className="tabular-nums" role="timer">{left}</span>
            </span>
          </div>
        </>
      ) : (
        <p role="status">{valid ? "This code expired." : "Deputy couldn’t verify the sign-in address."} Cancel and start a new sign-in.</p>
      )}
      <div className="flex flex-wrap gap-2">
        {valid && left && (
          <Button asChild>
            <a href={pending.verificationUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
              Open T3 verification <ExternalLink aria-hidden />
            </a>
          </Button>
        )}
        <Button type="button" disabled={busy === "cancel"} variant="outline" onClick={() => void run({ action: "cancel" })}>
          {busy === "cancel" ? "Cancelling…" : "Cancel"}
        </Button>
      </div>
    </div>
  );
}

function accountSummary(status: T3ConnectStatus | undefined) {
  if (!status) return null;
  if (status.state === "pending") return "Waiting for T3";
  if (status.state === "signedOut") return "Signed out";
  return "Signed in";
}

export function T3Connect({ children, notice, authorized }: { children: ReactNode; notice?: ReactNode; authorized?: T3RuntimeMode }) {
  const { status, run, error, busy } = useT3Account();
  const warning = signOutWarning(status);
  return (
    <section className="flex min-w-0 flex-col gap-4 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 font-medium"><Monitor aria-hidden className="size-5" />T3 Connect</h2>
        <span className="text-sm text-foreground/70">{accountSummary(status)}</span>
      </div>
      {!error && !authorized && notice}
      {error && (
        <p className="text-amber-800 dark:text-amber-300" role="alert">
          {error.error}{error.retryAfterSeconds ? ` Try again in ${error.retryAfterSeconds} seconds.` : ""}
        </p>
      )}
      {!status && (error ? (
        <Button className="self-start" type="button" variant="outline" onClick={() => window.location.reload()}>
          {error.code === "forbidden" ? "Sign in to Deputy again" : "Reload dashboard"}
        </Button>
      ) : <p className="text-foreground/70" role="status">Checking your T3 connection…</p>)}
      {warning && <p className="text-amber-800 dark:text-amber-300" role="alert">{warning}</p>}
      {status?.state === "signedOut" && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-prose text-foreground/75">
            Sign in once to let Deputy keep a T3 session on Railway and list your devices.
            Authorize Full access separately for each device you want to use.
          </p>
          <Button disabled={Boolean(busy)} type="button" onClick={() => void run({ action: "start" })}>
            {busy === "start" ? "Getting your code…" : "Sign in to T3 Connect"}
          </Button>
        </div>
      )}
      {status?.state === "pending" && <Verification key={status.expiresAt} pending={status} busy={busy} run={run} />}
      {status?.state === "signedIn" && (
        <T3Hosts key={status.accountId} account={status} authorized={authorized} notice={notice} busy={busy} run={run} issue={error?.code} />
      )}
      <p className="text-xs text-foreground/65">Deputy is an unofficial client based on T3 Code, independent of T3 Tools, Inc.</p>
      {error?.code !== "forbidden" && children}
    </section>
  );
}
